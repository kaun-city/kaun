import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { checkRefresh, healthNotice, refreshJobs, tenderFreshness } from "../apps/web/lib/refresh-health.ts"

const now = Date.parse("2026-12-20T12:00:00Z")
const ok = { event: "schedule", conclusion: "success", created_at: "2026-12-19T12:00:00Z" }
const failed = { ...ok, conclusion: "failure" }
const manual = { ...ok, event: "workflow_dispatch", display_title: "Manual grievances / dry run" }

test("all scheduled refresh workflows have an alert deadline", () => {
  const dir = new URL("../.github/workflows/", import.meta.url)
  const names = readdirSync(dir).filter(f => /^refresh-.*\.yml$/.test(f) &&
    /^\s*- cron:/m.test(readFileSync(new URL(f, dir), "utf8"))).map(f => f.slice(8,-4))
  assert.deepEqual(names.sort(), Object.keys(refreshJobs).filter(key => refreshJobs[key][1]).sort())
})

test("missing schedules, non-success and dry runs do not silently turn green", () => {
  assert.equal(checkRefresh("ifms", [failed, ok], now), "failed")
  assert.equal(checkRefresh("kppp", [{ ...ok, conclusion: "timed_out" }], now), "failed")
  assert.equal(checkRefresh("grievances", [manual, failed], now), "failed")
  assert.equal(checkRefresh("grievances", [{ ...manual, display_title: "Full refresh / grievances" }, failed], now), null)
  assert.equal(checkRefresh("pulse", [], now), "overdue")
  assert.equal(checkRefresh("pulse", [ok], now + 2 * 86400000), "overdue")
  assert.equal(checkRefresh("trade-licenses", [ok], now + 100 * 86400000), null)
  assert.equal(checkRefresh("ifms", [{ ...ok, created_at: "" }], now), "unknown")
})

test("the database can detect a silent green KPPP run", () => {
  assert.equal(tenderFreshness("2026-11-01", now), "overdue")
  assert.equal(tenderFreshness("2026-12-18", now), null)
  assert.equal(tenderFreshness(undefined, now), "unknown")
})

test("one notice per incident change, no fake recovery on an unknown check", () => {
  const healthy = healthNotice("healthy", [], {})
  assert.equal(healthy.message, null)
  const incident = healthNotice("healthy", [], { ifms: "failed" }, healthy.state)
  assert.match(incident.message, /BBMP work orders/)
  assert.match(incident.message, /No manual rerun/)
  assert.equal(healthNotice("healthy", [], { ifms: "failed" }, incident.state).message, null)
  const unknown = healthNotice("healthy", [], { ifms: "unknown" }, incident.state)
  assert.match(unknown.message, /Please check/)
  assert.match(healthNotice("healthy", [], {}, unknown.state).message, /healthy again/)
})

test("the maintenance runner reports partial roster data and API outages without hiding other failures", async t => {
  const old = process.env.CRON_SECRET
  const site = process.env.SITE_URL
  process.env.CRON_SECRET = "test-only"
  process.env.SITE_URL = "https://kaun.test"
  t.after(() => {
    for (const [key,value] of [["CRON_SECRET",old],["SITE_URL",site]]) {
      if (value == null) delete process.env[key]; else process.env[key] = value
    }
  })
  let notice
  const recent = { ...ok, created_at: new Date().toISOString(), id: 5 }
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input)
    if (url.pathname === "/api/health") return Response.json({
      status: "healthy", telegram: { configured: true }, crons: [],
      tables: [{ table: "tenders", latest_at: "2010-01-01" }],
    })
    if (url.pathname === "/api/telegram-digest") {
      notice = Object.fromEntries(url.searchParams)
      return Response.json({ ok: true })
    }
    if (url.pathname.endsWith("/runs/5/artifacts")) return Response.json({ artifacts: [{ name: "india-roster-attendance-review" }] })
    if (url.pathname.includes("refresh-pulse.yml")) return new Response(null, { status: 500 })
    if (url.pathname.includes("refresh-ifms.yml")) return Response.json({ workflow_runs: [{ ...recent, conclusion: "failure" }] })
    return Response.json({ workflow_runs: [recent] })
  })
  await import("../scripts/kaun-maintenance.mjs")
  assert.deepEqual(notice, { mode: "health", pulse: "unknown", ifms: "failed", kppp: "overdue", "india-roster": "review" })
})

test("a failed archive import needs manual attention even when the site is up", () => {
  const { message } = healthNotice("healthy", [], { "trade-licenses": "failed" })
  assert.match(message, /no scheduled retry/)
  assert.doesNotMatch(message, /No manual rerun/)
})
