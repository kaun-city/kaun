#!/usr/bin/env node
import { pathToFileURL } from "node:url"
import { download, publish } from "./lib/bbmp-ward-refresh.mjs"

// The January job may run before the register publishes any January data.
export function newestYear(records, today = new Date()) {
  let year = 0
  for (const record of records) {
    const date = record["Grievance Date"]
    if (date instanceof Date && date <= today) year = Math.max(year, date.getUTCFullYear())
  }
  if (year < 2026) throw new Error("No current or recent complaints in the register")
  return year
}

export function grievanceRows(records, year, today = new Date()) {
  const cutoff = today.toISOString().slice(0, 10)
  const wards = new Map()
  const ids = new Set()
  let latest = ""
  for (const record of records) {
    const date = record["Grievance Date"]
    // The register also contains 1900 placeholders and future dates.
    if (date?.getUTCFullYear() !== year) continue
    const day = date.toISOString().slice(0, 10)
    if (day > cutoff) continue
    const ward = record["Ward Name"]?.trim()
    const id = record["Complaint ID"]
    if (!ward || !id || ids.has(id)) throw new Error("Invalid or duplicate complaint")
    ids.add(id)
    if (day > latest) latest = day
    let row = wards.get(ward)
    if (!row) {
      row = { city_id: "bengaluru", ward_name: ward, year, category: "ALL",
        total_complaints: 0, closed: 0, registered: 0, in_progress: 0, reopened: 0 }
      wards.set(ward, row)
    }
    row.total_complaints++
    switch (record["Grievance Status"]) {
      case "Closed": row.closed++; break
      case "Registered": row.registered++; break
      case "In Progress": row.in_progress++; break
      case "ReOpen": row.reopened++; break
      // The original table only breaks out those four statuses.
      case "Rejected": case "Resolved": case "Long Term Solution": case "Non Relevant": case null: break
      default: throw new Error("Unknown complaint status")
    }
  }
  if (!ids.size) throw new Error(`No grievances found for ${year}`)
  return [...wards.values()].map(row => ({
    ...row, data_source: `Vonter/bbmp-citizen-grievances ODbL 1.0 ${latest}`,
  }))
}

async function main(args) {
  if (args.some(a => a !== "--dry-run" && !/^--year=\d{4}$/.test(a))) throw new Error("Expected --year=YYYY or --dry-run")
  const today = new Date()
  const target = args.find(a => a.startsWith("--year="))?.slice(7)
  if (target && (+target < 2026 || +target > today.getUTCFullYear()))
    throw new Error("Choose a year from 2026 through the current year")
  const records = await download("citizen-grievances", [
    "Complaint ID", "Grievance Date", "Ward Name", "Grievance Status",
  ])
  const year = target ? Number(target) : newestYear(records, today)
  const rows = grievanceRows(records, year, today)
  if (!target && today.getTime() - Date.parse(rows[0].data_source.slice(-10)) > 60 * 86400000)
    throw new Error("Latest reported grievance is more than 60 days old")
  // Floor from the 6 Dec 2026 snapshot, including the first import into an empty year.
  if (year === 2026 && (rows.length < 489 || rows.reduce((n, r) => n + r.total_complaints, 0) < 333299))
    throw new Error("Grievances coverage below the verified December 2026 snapshot")
  await publish({ table: "ward_grievances", year, rows, count: "total_complaints", dryRun: args.includes("--dry-run") })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
