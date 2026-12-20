#!/usr/bin/env node
// The BBMP register closed in September 2026. Import the final 2026 archive
// only. Previous years have different labels and coverage in OpenCity.
import { pathToFileURL } from "node:url"
import { download, publish } from "./lib/bbmp-ward-refresh.mjs"

export function tradeRows(records) {
  const wards = new Map()
  const applications = new Map()
  for (const record of records) {
    const date = record.Date
    if (date?.getUTCFullYear() !== 2026) continue
    const id = record["Application ID"]
    const ward = record.Ward?.trim()
    const ac = record.Constituency?.trim()
    const type = record["Application Type"]
    const amount = record["Total Paid Amount"]
    if (!id || !ward || !ac || !["New", "Renewal"].includes(type) || !Number.isFinite(amount) || amount < 0)
      throw new Error("Invalid trade application")
    let row = wards.get(ward)
    if (!row) {
      row = { city_id: "bengaluru", ward_name: ward, assembly_constituency: ac, year: 2026,
        total_licenses: 0, new_licenses: 0, renewals: 0, total_revenue: 0, trades: new Map(),
        data_source: "Vonter/bbmp-trade-license ODbL 1.0 2026-09-12" }
      wards.set(ward, row)
    }
    if (row.assembly_constituency !== ac) throw new Error("Ambiguous ward constituency")
    // One application can have several trade lines, each repeating the entire fee.
    const signature = JSON.stringify([date, ward, type, amount])
    let app = applications.get(id)
    if (!app) {
      app = { signature, trades: new Set() }
      applications.set(id, app)
      row.total_licenses++
      if (type === "New") row.new_licenses++
      else row.renewals++
      row.total_revenue += Math.round(amount * 100)
    }
    if (app.signature !== signature) throw new Error("Conflicting trade application")
    const trade = record["Major Trade"]?.trim()
    if (trade && !app.trades.has(trade)) {
      app.trades.add(trade)
      row.trades.set(trade, (row.trades.get(trade) ?? 0) + 1)
    }
  }
  return [...wards.values()].map(({ trades, ...row }) => ({
    ...row, total_revenue: row.total_revenue / 100,
    top_trade_type: [...trades].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  }))
}

async function main(args) {
  if (args.some(a => a !== "--dry-run")) throw new Error("Usage: refresh-trade-licenses.mjs [--dry-run]")
  const rows = tradeRows(await download("trade-license", [
    "Application ID", "Application Type", "Date", "Ward", "Constituency", "Total Paid Amount", "Major Trade",
  ], {
    ref: "fed3e59f8f76a522b74d217c42dcb644cc494ea7",
    sha256: "eb369968ced6cc82a5357e454b83d791c3c4b9e43f21d7979b8690d8b6639178",
  }))
  if (rows.length !== 198 || rows.reduce((n, r) => n + r.total_licenses, 0) !== 68803)
    throw new Error("Unexpected coverage for the final trade archive")
  await publish({ table: "ward_trade_licenses", year: 2026, rows, count: "total_licenses", dryRun: args.includes("--dry-run") })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
