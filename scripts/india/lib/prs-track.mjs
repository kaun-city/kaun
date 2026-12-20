import { parseCsv } from "../../lib/parsers.mjs"
import { politeFetch } from "./http.mjs"

// PRS's LS18 Download Data link. The old file_path URL now serves an LS17
// workbook with a 200 response. Validate the contents before either writer runs.
export const PRS_MP_TRACK = "https://prsindia.org/mptrack/download?id=25"
export const MINISTER_NOTE_RE = /this mp is a minister/i

export function parsePrsMpTrack(csvText, { validate = false } = {}) {
  const [head = [], ...data] = parseCsv(csvText)
  const keys = head.map(h => h.trim())
  const required = ["mp_name", "pc_name", "state", "mp_note", "mp_house"]
  if (validate) required.push("mp_election_index", "term_end_date", "term", "attendance",
    "questions", "debates", "private_member_bills")
  for (const key of required) {
    if (!keys.includes(key)) throw new Error(`PRS CSV missing column ${key}`)
  }
  const rows = data.filter(r => r.some(Boolean)).map(r => {
    const row = Object.fromEntries(keys.map((key, i) => [key, r[i]?.trim() ?? ""]))
    if (validate && (r.length !== keys.length || !/^18\d{4}$/.test(row.mp_election_index)
      || row.mp_house !== "Lok Sabha" || !row.mp_name || !row.pc_name || !row.state
      || !row.term_end_date || !row.mp_note)) throw new Error("Malformed or wrong-term PRS LS18 record")
    return { ...row, house: /rajya/i.test(row.mp_house) ? "RS" : "LS",
      is_minister: MINISTER_NOTE_RE.test(row.mp_note), sitting: row.term_end_date === "In Office" }
  })
  if (validate && (!rows.some(r => r.is_minister) || !rows.some(r => r.sitting)
    || !rows.some(r => /^\d/.test(r.attendance)))) throw new Error("PRS LS18 data incomplete")
  return rows
}

export async function fetchPrsMpTrack() {
  const csv = await politeFetch(PRS_MP_TRACK, { namespace: "prs", json: false, maxAgeMs: 7 * 24 * 3600e3 })
  return parsePrsMpTrack(csv, { validate: true })
}

// PRS now includes both the departed MP and the successor after a by-election.
export function prsSeatKey(pcCode, sitting) {
  return pcCode + (sitting ? ":sitting" : ":departed")
}
