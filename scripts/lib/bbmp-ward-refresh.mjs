// ODbL 1.0, Vonter. See wiki/docs/bengaluru/sources/opencity.md.
// Only read the columns used to build public ward aggregates.
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet"
import { compressors } from "hyparquet-compressors"
import { createHash } from "node:crypto"

export async function download(dataset, columns, { ref = "main", sha256 } = {}) {
  const url = `https://raw.githubusercontent.com/Vonter/bbmp-${dataset}/${ref}/data/${dataset}.parquet`
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`${dataset}: HTTP ${response.status}`)
  const file = await response.arrayBuffer()
  if (sha256 && createHash("sha256").update(new Uint8Array(file)).digest("hex") !== sha256)
    throw new Error("Trade archive checksum mismatch")
  const metadata = await parquetMetadataAsync(file)
  for (const name of columns) {
    if (!metadata.schema.some(field => field.name === name)) throw new Error(`Missing column: ${name}`)
  }
  const rows = await parquetReadObjects({ file, metadata, columns, compressors })
  if (!rows.length || rows.length !== Number(metadata.num_rows)) throw new Error("Empty or incomplete Parquet")
  return rows
}

export function validateCoverage(existing, rows, count) {
  const next = new Map(rows.map(row => [row.ward_name, row]))
  if (!rows.length || next.size !== rows.length) throw new Error("Missing or duplicate ward aggregates")
  // Each request covers one year (and only category ALL for grievances).
  // The DB unique keys do not include city_id.
  for (const old of existing) {
    const row = next.get(old.ward_name)
    if (!row || row.city_id !== old.city_id || row[count] < old[count])
      throw new Error("Source would omit a ward, overwrite a different city, or reduce its total")
    if (old.data_source?.startsWith("Vonter/") && old.data_source.slice(-10) > row.data_source.slice(-10))
      throw new Error("Snapshot predates the loaded source")
  }
  return existing.length === rows.length && existing.every(old =>
    Object.entries(next.get(old.ward_name)).every(([key, value]) => old[key] === value))
}

export async function publish({ table, year, rows, count, dryRun }) {
  const total = rows.reduce((sum, row) => sum + row[count], 0)
  console.log(`${table} ${year}: ${total} across ${rows.length} ward labels, ${rows[0]?.data_source}`)
  const { selectRows, upsertRows } = await import("./db.mjs")
  const complaints = table === "ward_grievances"
  const existing = await selectRows(table, {
    select: "*", year: `eq.${year}`, ...(complaints ? { category: "eq.ALL" } : {}),
  })
  if (existing.length >= 1000) throw new Error("Cannot verify coverage at the API row limit")
  if (validateCoverage(existing, rows, count)) return console.log("Unchanged")
  if (dryRun) return console.log("Dry run, validated without writes")
  // One PostgREST transaction for the entire snapshot. Never increment totals.
  await upsertRows(table, rows, complaints ? "ward_name,year,category" : "ward_name,year")
  console.log("Published")
}
