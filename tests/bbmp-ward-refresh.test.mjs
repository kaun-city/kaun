import test from "node:test"
import assert from "node:assert/strict"
import { grievanceRows, newestYear } from "../scripts/refresh-grievances.mjs"
import { tradeRows } from "../scripts/refresh-trade-licenses.mjs"
import { validateCoverage } from "../scripts/lib/bbmp-ward-refresh.mjs"

const application = {
  "Application ID": 3n, "Application Type": "New", "Total Paid Amount": 60.1,
  Date: new Date("2026-02-03"), Ward: "Ward A", Constituency: "AC", "Major Trade": "Tea",
}
const complaint = {
  "Complaint ID": "1", "Grievance Date": new Date("2026-01-02"), "Ward Name": "Ward A", "Grievance Status": "Closed",
}
const day = new Date("2026-02-01")

test("multi-trade applications contribute one fee and one count", () => {
  const [result] = tradeRows([application, { ...application, "Major Trade": "Milk" },
    { ...application, "Application ID": 4n, "Application Type": "Renewal" },
    { ...application, Date: new Date("2025-12-31") }])
  assert.equal(result.total_licenses, 2)
  assert.equal(result.new_licenses, 1)
  assert.equal(result.renewals, 1)
  assert.equal(result.top_trade_type, "Tea")
  assert.equal(result.total_revenue, 120.2)
  assert.throws(() => tradeRows([application, { ...application, "Total Paid Amount": 45 }]), /Conflicting/)
  assert.throws(() => tradeRows([{ ...application, "Total Paid Amount": null }]), /Invalid/)
})

test("historical, future and duplicate complaints cannot inflate totals", () => {
  const [result] = grievanceRows([complaint, { ...complaint, "Complaint ID": "2", "Grievance Status": null },
    { ...complaint, "Grievance Date": new Date("2025-12-31") },
    { ...complaint, "Grievance Date": new Date("2026-11-01") }], 2026, day)
  assert.equal(result.total_complaints, 2)
  assert.equal(result.closed, 1)
  assert.match(result.data_source, /2026-01-02$/)
  assert.throws(() => grievanceRows([complaint, complaint], 2026, day), /duplicate/)
  assert.throws(() => grievanceRows([], 2026, day), /No grievances/)
})

test("replacement requires full coverage, preserves other cities, allows status updates and skips repeats", () => {
  const [row] = grievanceRows([complaint], 2026, day)
  const compare = (...rows) => validateCoverage([row], rows, "total_complaints")
  assert.equal(compare(row), true)
  assert.equal(compare({ ...row, closed: 0, registered: 1 }), false)
  for (const changed of [{ ward_name: "Ward B" }, { city_id: "other" }, { total_complaints: 0 }])
    assert.throws(() => compare({ ...row, ...changed }), /Source would/)
  assert.throws(() => compare({ ...row, data_source: "Vonter/old 2026-01-01" }), /predates/)
  assert.throws(() => compare(row, row), /duplicate/)
})

test("January can finish the preceding register without importing a future placeholder", () => {
  assert.equal(newestYear([complaint, { ...complaint, "Grievance Date": new Date("2048-01-01") }],
    new Date("2027-01-02")), 2026)
  assert.throws(() => newestYear([], day), /No current/)
})
