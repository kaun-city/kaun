import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { collectIfmsRows } from "../scripts/adapters/ifms.mjs"

const first = { rid: "1", rname: "001 First" }
const second = { rid: "2", rname: "002 Second" }
const bill = { wcname: "001-26-000006", wbid: "10" }

function portal(t, wards, grids = {}) {
  const relay = process.env.KAUN_EGRESS_URL
  delete process.env.KAUN_EGRESS_URL
  t.after(() => { if (relay !== undefined) process.env.KAUN_EGRESS_URL = relay })
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { origin, pathname, searchParams } = new URL(url)
    assert.equal(origin, "https://accounts.bbmp.gov.in")
    if (pathname === "/PublicView/") {
      return new Response("", { headers: { "set-cookie": "PHPSESSID=test; Path=/" } })
    }
    assert.equal(init.headers.Cookie, "PHPSESSID=test")
    if (searchParams.get("pAction") === "LoadCombo") {
      return wards instanceof Response ? wards : Response.json(wards)
    }
    assert.equal(searchParams.get("pAction"), "LoadPaymentGridData")
    return Response.json(grids[searchParams.get("pWardID")])
  })
}

test("IFMS rejects an upstream HTTP 500 before the payment grid", async t => {
  portal(t, new Response("", { status: 500 }))
  await assert.rejects(collectIfmsRows(), /IFMS LoadCombo returned HTTP 500/)
})

test("IFMS fails when all wards report no work orders", async t => {
  portal(t, [first], { 1: [] })
  await assert.rejects(collectIfmsRows(), /no work orders/)
})

test("IFMS refuses an incomplete snapshot despite a valid first ward", async t => {
  portal(t, [first, second], { 1: [bill], 2: { rError: "unavailable" } })
  await assert.rejects(collectIfmsRows(), /ward 2: unavailable/)
})

test("IFMS rejects unrecognised grid responses", async t => {
  portal(t, [first], { 1: {} })
  await assert.rejects(collectIfmsRows(), /Invalid IFMS payment grid/)
})

test("IFMS keeps the latest bill and permits individually empty wards", async t => {
  portal(t, [first, second], { 1: [bill, { ...bill, wbid: "14" }], 2: [] })
  const rows = await collectIfmsRows()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].work_order_id, bill.wcname)
  assert.equal(rows[0].ifms_wbid, 14)
})

test("IFMS scoped runs cannot replace all work orders", () => {
  for (const option of ["--limit", "--ward"]) {
    const result = spawnSync(process.execPath, ["scripts/adapters/ifms.mjs", option, "1"], {
      env: { NODE_EXTRA_CA_CERTS: "scripts/adapters/ca/godaddy-g2.pem" },
      encoding: "utf8",
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /require --dry-run/)
  }
})
