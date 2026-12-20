import { test } from "node:test"
import assert from "node:assert/strict"
import { parsePrsMpTrack, prsSeatKey } from "../scripts/india/lib/prs-track.mjs"
import { completedSessions, distinctAttendance } from "../scripts/india/mp-activity.mjs"

const example = [
  "mp_name,pc_name,state,mp_note,mp_house,mp_election_index,term_end_date,term,attendance,questions,debates,private_member_bills",
  "A,Seat,State,This MP is a minister.,Lok Sabha,180537,In Office,Second Term,NA,NA,NA,NA",
  "B,Seat,State,Data corresponds to the period,Lok Sabha,180538,20-03-2026,First Term,83%,10,20,0",
].join("\n")
const parse = csv => parsePrsMpTrack(csv, { validate: true })

test("the live PRS parser rejects wrong-term, missing and truncated sources before writes", () => {
  for (const broken of ["PK\\x03\\x04", "", example.replace("180537", "170537"),
    example.replace("mp_name", "name"), example.replace("minister", "member"), example.slice(0, -3)]) {
    assert.throws(() => parse(broken))
  }
  const [current, previous] = parse(example)
  assert.equal(current.is_minister, true)
  assert.equal(previous.is_minister, false)
  assert.notEqual(prsSeatKey("27-16", current.sitting), prsSeatKey("27-16", previous.sitting))
})

test("scheduled or incomplete session dates cannot become zero attendance", () => {
  const sessions = [{ dates: ["2026-12-03"] }, { dates: ["2026-12-21", "2026-12-30"] }]
  for (const date of ["2026-12-20", "2026-12-21", "2026-12-30"]) {
    assert.deepEqual(completedSessions(sessions, new Date(date)), sessions.slice(0, 1))
  }
  assert.deepEqual(completedSessions(sessions, new Date("2026-12-30T18:31Z")), sessions)
})

test("hold conflicting divisions and counts above session duration, deduplicate identical records", () => {
  const rows = [[1, 2], [1, 17], [2, 0], [2, 0], [3, 31]].map(([mp_id, signed_days]) =>
    ({ mp_id, signed_days, sittings_held: 30 }))
  const { safe, review } = distinctAttendance(rows)
  assert.deepEqual(safe, [rows[2]])
  assert.deepEqual(review, [rows[0], rows[1], rows[4]])
})
