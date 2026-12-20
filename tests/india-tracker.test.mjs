import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { INDIA_REVALIDATE_SECONDS } from "../apps/web/lib/india/constants.ts"

// Resolve the web app's extensionless TypeScript imports under node:test.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.startsWith(".") && !specifier.endsWith(".ts") ? specifier + ".ts" : specifier, context)
  },
})
const { fetchTrackerPage, TRACKER_LIMIT } = await import("../apps/web/lib/india/api.ts")
hooks.deregister()

const month = "2026-10-01"
const projects = Array.from({ length: 1100 }, (_, i) => ({
  project_code: String(1000 + i), st_code: i < 1000 ? 29 : 36, state_raw: i < 1000 ? "Karnataka" : "Telangana",
}))
const codeList = rows => "in.(" + rows.map(r => r.project_code).join(",") + ")"

function mockReads(t, changes) {
  const previous = process.env.NEXT_PUBLIC_KAUN_INDIA_FIXTURES
  process.env.NEXT_PUBLIC_KAUN_INDIA_FIXTURES = "0"
  t.after(() => {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_KAUN_INDIA_FIXTURES
    else process.env.NEXT_PUBLIC_KAUN_INDIA_FIXTURES = previous
  })
  const queries = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const q = Object.fromEntries(new URL(url).searchParams)
    queries.push({ ...q, revalidate: init.next?.revalidate })
    const offset = Number(q.offset ?? 0)
    if (q.select === "report_month") return Response.json([{ report_month: month }])
    if (q.or) return Response.json([])
    if (q.report_month) return Response.json(changes.slice(offset, offset + Number(q.limit)))
    if (q.project_code) return Response.json(projects.filter(p => q.project_code.includes(p.project_code)))
    const scope = q.st_code ? projects.filter(p => q.st_code === "eq." + p.st_code) : projects
    return Response.json(scope.slice(offset, offset + Number(q.limit)))
  })
  return queries
}

test("national tracker fills a ranked window past inactive projects and stops at the cap", async t => {
  const changes = [{ project_code: "inactive" }, ...projects].map(p => ({
    ...p, report_month: month, cost_overrun_cr: 10, revised_cost_cr: 50,
  }))
  const queries = mockReads(t, changes)
  const { total, rows, states } = await fetchTrackerPage({})
  const shown = projects.slice(0, TRACKER_LIMIT)
  assert.equal(total, projects.length)
  assert.deepEqual(rows.map(r => r.project_code), shown.map(p => p.project_code))
  assert.deepEqual(states.map(s => s.count), [1000, 100])
  assert.ok(queries.every(q => q.revalidate === INDIA_REVALIDATE_SECONDS))
  const pages = queries.filter(q => q.report_month)
  assert.deepEqual(pages.map(q => Number(q.offset)), [0, TRACKER_LIMIT])
  assert.ok(pages.every(q => q.order === "cost_overrun_cr.desc.nullslast,project_code.asc"))
  const wide = queries.filter(q => q.select.includes("project_name"))
  assert.equal(wide.length, 1)
  assert.equal(wide[0].project_code, codeList(shown))
  assert.equal(queries.find(q => q.or).project_code, codeList(shown))
})

test("state tracker retains the national menu and scopes sorting and counts to the selected state", async t => {
  const queries = mockReads(t, [{ project_code: "2001", report_month: month, schedule_slip_months: 8 }])
  const { total, rows, states } = await fetchTrackerPage({ stCode: 36, sort: "schedule_slip" })
  assert.equal(total, 100)
  assert.deepEqual(states.map(s => s.st_code), [29, 36])
  assert.deepEqual(rows.map(r => r.project_code), ["2001"])
  const report = queries.find(q => q.report_month)
  assert.equal(report.order, "schedule_slip_months.desc.nullslast")
  assert.equal(report.project_code, codeList(projects.slice(1000)))
  assert.equal(queries.filter(q => q.select.includes("project_name")).length, 1)
})
