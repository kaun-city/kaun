#!/usr/bin/env node
// ifms.mjs — Ingest live work orders from BBMP IFMS PublicView.
// Usage: node scripts/adapters/ifms.mjs [--dry-run [--ward <rid>] [--limit <N>]]
// Env:   SUPABASE_URL, SUPABASE_SERVICE_KEY, SUPABASE_MANAGEMENT_TOKEN
//
// The PublicView portal at accounts.bbmp.gov.in publishes every BBMP work
// bill the internal IFMS system processes — contractor code + name,
// division, budget head, start/end dates, order/SBR/BR references, and
// the current step in the 13-level approval chain. Citizens use this to
// see where any given work order is stuck in the payment pipeline.
//
// Flow:
//   1. GET /?l=1              → seed PHPSESSID + dgLanguage session
//   2. LoadCombo ward list    → all wards (legacy "o"/"oo" + new GBA)
//   3. For each new GBA ward: LoadPaymentGridData
//   4. Parse each row's jobcode + brdetails HTML blobs
//   5. Stage the fresh rows, then swap them in for data_source='ifms_direct' in one transaction

import { readFileSync } from "fs"
import { fileURLToPath } from "url"
import { dirname, resolve } from "path"
import { egressConfigured, egressFetch } from "../lib/egress.mjs"

// lib/db.mjs exits at import when Supabase env is missing; load it only when a
// query runs, so --dry-run and the tests can import this module.
async function dbQuery(sql) {
  const { dbQuery: query } = await import("../lib/db.mjs")
  return query(sql)
}

// Kaun ward crosswalk: IFMS tags rows with the BBMP-Final-225 ward number;
// the map/`wards`/wiki render DataMeet-243. We classify every ingested row up
// front so it lands on the right ward (and city-wide buckets stay city-wide)
// without waiting for a backfill. Single source of truth: the committed
// data/ward-crosswalk/ artifact. See its METHODOLOGY.md.
const _xw = JSON.parse(readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)),
    "../../data/ward-crosswalk/bbmp2023_225_to_datameet_243.json"), "utf8"))
const XWALK_225_TO_243 = new Map(
  _xw.rows.filter(r => r.datameet243_no != null).map(r => [r.bbmp225_no, r.datameet243_no]))
const CITYWIDE_225 = new Set([301, 303, 304, 307, 308, 309, 310, 313, 314, 317, 318])
function classifyWard(wardNo) {
  if (XWALK_225_TO_243.has(wardNo)) return { bbmp_ward_no: XWALK_225_TO_243.get(wardNo), ward_class: "ward" }
  if (CITYWIDE_225.has(wardNo)) return { bbmp_ward_no: null, ward_class: "citywide" }
  return { bbmp_ward_no: null, ward_class: "unmapped" }
}

// BBMP's IFMS server ships an incomplete cert chain — leaf cert signed by
// GoDaddy G2 intermediate, but the intermediate itself is not served.
// Browsers fetch it from the AIA URL; Node's fetch does not. The fix is to
// add the intermediate to Node's trusted roots at startup via
// NODE_EXTRA_CA_CERTS — we ship the intermediate at scripts/adapters/ca/.
// Through the India egress relay (scripts/lib/egress.mjs) the relay supplies
// the intermediate itself, so the bundle is only needed for direct fetches.
function requireCaBundle() {
  if (process.env.NODE_EXTRA_CA_CERTS || egressConfigured()) return
  console.error("IFMS requires a CA bundle. Re-run with:")
  console.error("  NODE_EXTRA_CA_CERTS=scripts/adapters/ca/godaddy-g2.pem node scripts/adapters/ifms.mjs ...")
  process.exit(1)
}

const DRY_RUN = process.argv.includes("--dry-run")
const WARD_ARG = process.argv.includes("--ward")
  ? process.argv[process.argv.indexOf("--ward") + 1]
  : null
const LIMIT_ARG = process.argv.includes("--limit")
  ? parseInt(process.argv[process.argv.indexOf("--limit") + 1], 10)
  : null

const IFMS_BASE = "https://accounts.bbmp.gov.in/PublicView"
const HOME_URL = `${IFMS_BASE}/?l=1`
const DATA_URL = `${IFMS_BASE}/vss00CvStatusData.php`

const HEADERS_BASE = {
  "User-Agent": "Mozilla/5.0 (compatible; KaunBot/1.0; civic-transparency)",
  "Accept": "application/json, text/javascript, */*; q=0.01",
  "Referer": HOME_URL,
  "X-Requested-With": "XMLHttpRequest",
}

const MONTHS = { Jan:"01", Feb:"02", Mar:"03", Apr:"04", May:"05", Jun:"06",
                 Jul:"07", Aug:"08", Sep:"09", Oct:"10", Nov:"11", Dec:"12" }

function parseIfmsDate(s) {
  if (!s) return null
  const m = s.match(/(\d{1,2})-(\w{3})-(\d{4})/)
  if (!m) return null
  const mm = MONTHS[m[2]]
  if (!mm) return null
  return `${m[3]}-${mm}-${m[1].padStart(2, "0")}`
}

function between(haystack, startMarker, endChars = "<&") {
  const i = haystack.indexOf(startMarker)
  if (i < 0) return null
  const rest = haystack.slice(i + startMarker.length)
  const re = new RegExp(`[${endChars}]`)
  const m = rest.match(re)
  return (m ? rest.slice(0, m.index) : rest).trim() || null
}

function parseJobcode(jobcode) {
  if (!jobcode) return {}
  // Normalise HTML entities we actually use
  const h = jobcode.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
  return {
    start_date: parseIfmsDate(between(h, "Start :")),
    end_date: parseIfmsDate(between(h, "End :")),
    division: between(h, "Division :"),
    budget_head: between(h, "Budget :"),
    contractor_raw: between(h, "Contractor :"),
  }
}

function parseContractor(raw) {
  if (!raw) return { contractor_code: null, contractor_name: null }
  const m = raw.match(/^(\d{3,8})\s+(.+)$/)
  if (m) return { contractor_code: m[1], contractor_name: m[2].trim() }
  return { contractor_code: null, contractor_name: raw.trim() }
}

function parseBrDetails(brdetails) {
  if (!brdetails) return {}
  const h = brdetails.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
  // The brdetails blob looks like: "Order : X<br/>SBR : Y<br/>BR : Z<br/><br/>Payment : P"
  // Split on <br/> and look for labelled segments so "BR" doesn't collide with "SBR".
  const segments = h.split(/<br\s*\/?>/i).map(s => s.trim()).filter(Boolean)
  const grab = (label) => {
    const hit = segments.find(s => s.startsWith(label))
    if (!hit) return null
    return hit.slice(label.length).trim() || null
  }
  return {
    order_ref: grab("Order :"),
    sbr_ref: grab("SBR :"),
    bill_ref: grab("BR :"),
    payment_status: grab("Payment :"),
  }
}

function deriveFy(wcname) {
  // wcname like "001-26-000006" → FY ending in 2026 → "2025-26"
  const m = wcname?.match(/^\d+-(\d{2})-/)
  if (!m) return null
  const yy = parseInt(m[1], 10)
  const fullEnd = 2000 + yy
  return `${fullEnd - 1}-${String(yy).padStart(2, "0")}`
}

function parseWardNo(rname) {
  // rname examples: "001 Kempegowda", "o017 Shettihalli", "oo194 Gottigere"
  const m = rname.match(/^o*(\d+)\s/)
  return m ? parseInt(m[1], 10) : null
}

function isNewGbaWard(w) {
  if (w.rid === "300") return false           // "000 Common" bucket
  if (/^o+\d/i.test(w.rname)) return false    // legacy wards prefixed with one or more 'o's
  return true
}

async function handshake() {
  const res = await egressFetch(HOME_URL, { headers: { "User-Agent": HEADERS_BASE["User-Agent"] } })
  if (!res.ok) throw new Error(`Handshake failed: ${res.status}`)
  const setCookie = res.headers.get("set-cookie") ?? ""
  const phpMatch = setCookie.match(/PHPSESSID=([^;]+)/)
  if (!phpMatch) throw new Error("No PHPSESSID from handshake")
  await res.text() // drain body so session state sticks
  return `PHPSESSID=${phpMatch[1]}`
}

async function ifmsGet(path, cookie) {
  const res = await egressFetch(`${DATA_URL}?${path}`, {
    headers: { ...HEADERS_BASE, Cookie: cookie },
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`IFMS ${new URLSearchParams(path).get("pAction")} returned HTTP ${res.status}`)
  }
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Non-JSON response for ${path.slice(0, 80)}: ${text.slice(0, 120)}`)
  }
}

async function fetchWardList(cookie) {
  const data = await ifmsGet("pAction=LoadCombo&pTableName=vssmasters.vss20toward", cookie)
  if (data?.rError) throw new Error(`IFMS ward list: ${data.rError}`)
  if (!Array.isArray(data) || !data.length) throw new Error("IFMS ward list missing or empty")
  for (const ward of data) {
    if (!/^\d+$/.test(ward?.rid) || typeof ward.rname !== "string" || !ward.rname.trim()) {
      throw new Error("Invalid IFMS ward list entry")
    }
  }
  return data.map(ward => ({ ...ward, rid: String(ward.rid) }))
}

async function fetchWardGrid(cookie, rid) {
  const params = new URLSearchParams({
    pAction: "LoadPaymentGridData",
    pCriteria: "", pDateFrom: "", pDateTo: "", pDateType: "",
    pOrderBy: "", pFinancialYearID: "", pBudgetHeadID: "", pDDOIDs: "",
    pWardIDs: rid, pDateFilterYN: "N", pWardID: rid,
  })
  const data = await ifmsGet(params.toString(), cookie)
  if (data?.rError) throw new Error(`IFMS ward ${rid}: ${data.rError}`)
  if (!Array.isArray(data)) throw new Error(`Invalid IFMS payment grid for ward ${rid}`)
  if (data.some(row => typeof row?.wcname !== "string" || !row.wcname.trim())) {
    throw new Error(`Missing IFMS work order ID in ward ${rid}`)
  }
  return data
}

function rowToDb(row, wardNo, wardName) {
  const job = parseJobcode(row.jobcode)
  const { contractor_code, contractor_name } = parseContractor(job.contractor_raw)
  const br = parseBrDetails(row.brdetails)
  const amount = row.amount ? parseFloat(row.amount) : null
  return {
    work_order_id: row.wcname,
    ward_no: wardNo,
    description: (row.nameofwork ?? "").trim().substring(0, 500),
    contractor_name,
    contractor_code,
    contractor_phone: null,
    sanctioned_amount: amount,
    net_paid: null,
    deduction: null,
    fy: deriveFy(row.wcname),
    division: job.division,
    budget_head: job.budget_head,
    start_date: job.start_date,
    end_date: job.end_date,
    order_ref: br.order_ref,
    sbr_ref: br.sbr_ref,
    bill_ref: br.bill_ref,
    payment_status: br.payment_status,
    data_source: "ifms_direct",
    ifms_wbid: row.wbid ? parseInt(row.wbid, 10) : null,
    source_ward_name: wardName,
    ...classifyWard(wardNo),
  }
}

async function ensureSchema() {
  if (DRY_RUN) return
  const cols = [
    ["contractor_code", "text"],
    ["division", "text"],
    ["budget_head", "text"],
    ["start_date", "date"],
    ["end_date", "date"],
    ["order_ref", "text"],
    ["sbr_ref", "text"],
    ["bill_ref", "text"],
    ["payment_status", "text"],
    ["data_source", "text"],
    ["ifms_wbid", "bigint"],
    ["source_ward_name", "text"],
    ["bbmp_ward_no", "integer"],
    ["ward_class", "text"],
  ]
  for (const [name, type] of cols) {
    try {
      await dbQuery(`ALTER TABLE bbmp_work_orders ADD COLUMN IF NOT EXISTS ${name} ${type};`)
    } catch (e) {
      console.warn(`  could not add column ${name} (${type}):`, e.message)
    }
  }
}

// The swap replaces every IFMS row. A single failed ward would erase
// its previous bills, so only a complete scrape may reach the database.
export async function collectIfmsRows() {
  const cookie = await handshake()
  console.log(`  session established`)

  const allWards = await fetchWardList(cookie)
  const targets = WARD_ARG
    ? allWards.filter(w => w.rid === WARD_ARG)
    : allWards.filter(isNewGbaWard)
  console.log(`  ${allWards.length} wards in IFMS, targeting ${targets.length}${WARD_ARG ? "" : " (new GBA only)"}`)

  let wardsWithData = 0
  const allRows = []

  const list = LIMIT_ARG ? targets.slice(0, LIMIT_ARG) : targets
  for (let i = 0; i < list.length; i++) {
    const w = list[i]
    const wardNo = parseWardNo(w.rname)
    const rows = await fetchWardGrid(cookie, w.rid)
    if (rows.length) wardsWithData++
    for (const row of rows) allRows.push(rowToDb(row, wardNo, w.rname))
    if ((i + 1) % 20 === 0 || i === list.length - 1) {
      console.log(`  [${i + 1}/${list.length}] ${w.rname}: ${rows.length} rows (running total: ${allRows.length})`)
    }
    if (i + 1 < list.length) await new Promise(r => setTimeout(r, 250))
  }

  console.log(`  Done scraping: ${allRows.length} raw rows from ${wardsWithData}/${list.length} wards`)
  if (!allRows.length) throw new Error("IFMS returned no work orders. Previous data left unchanged.")

  // IFMS returns one row per bill-stage (work order raised → SBR → BR →
  // payment released), so the same work_order_id appears multiple times
  // as the bill progresses. The canonical bbmp_work_orders table has a
  // UNIQUE (work_order_id, fy) constraint, so collapse to one row per
  // (work_order_id, fy) keeping the most advanced bill — that's the
  // highest ifms_wbid, which corresponds to the latest bill raised.
  const byKey = new Map()
  for (const r of allRows) {
    const key = `${r.work_order_id}|${r.fy ?? ""}`
    const existing = byKey.get(key)
    if (!existing || (r.ifms_wbid ?? 0) > (existing.ifms_wbid ?? 0)) {
      byKey.set(key, r)
    }
  }
  const deduped = [...byKey.values()]
  console.log(`  After dedupe on (work_order_id, fy): ${deduped.length} unique rows`)

  return deduped
}

async function main() {
  requireCaBundle()
  const startedAt = new Date().toISOString()
  console.log(`[${startedAt}] IFMS refresh started${DRY_RUN ? " (dry-run)" : ""}${WARD_ARG ? ` ward=${WARD_ARG}` : ""}${LIMIT_ARG ? ` limit=${LIMIT_ARG}` : ""}`)

  if (!DRY_RUN && (WARD_ARG !== null || LIMIT_ARG !== null)) {
    throw new Error("IFMS --ward and --limit require --dry-run because a refresh replaces all IFMS rows")
  }
  const deduped = await collectIfmsRows()

  if (DRY_RUN) {
    console.log("Dry-run complete. No database changes.")
    return
  }

  await ensureSchema()
  await replaceIfmsRows(deduped)
  console.log(`[${new Date().toISOString()}] Done. Replaced IFMS work orders with ${deduped.length} rows.`)
}

const STAGING = "bbmp_work_orders_ifms_staging"

/** Dollar-quote a SQL literal with a tag the text cannot contain. */
export function dollarQuote(text) {
  let tag = "ifms"
  while (text.includes(`$${tag}$`)) tag += "x"
  return `$${tag}$${text}$${tag}$`
}

/**
 * The SQL that swaps the staged rows in: one transaction, so a failure leaves
 * the previous week's IFMS rows in place instead of a half-loaded table.
 */
export function swapSql(columns) {
  const cols = columns.map(column => `"${column.replace(/"/g, '""')}"`)
  return [
    "BEGIN;",
    "DELETE FROM public.bbmp_work_orders WHERE data_source = 'ifms_direct';",
    `INSERT INTO public.bbmp_work_orders (${cols.join(", ")})`,
    `  SELECT ${cols.map(col => `r.${col}`).join(", ")}`,
    `  FROM public.${STAGING} s, jsonb_populate_record(NULL::public.bbmp_work_orders, s.row) r;`,
    "COMMIT;",
  ].join("\n")
}

/**
 * Replace every data_source='ifms_direct' row. Legacy opencity rows are left
 * alone; the canonical table's UNIQUE (work_order_id, fy) holds because the
 * rows were deduped on exactly that key.
 *
 * The rows are staged first (many requests), then swapped in by a single
 * transaction (one request). Before this, a DELETE followed by batched REST
 * inserts could stop halfway and leave work orders missing until next week.
 */
async function replaceIfmsRows(rows) {
  await dbQuery([
    `CREATE TABLE IF NOT EXISTS public.${STAGING} (row jsonb NOT NULL);`,
    `ALTER TABLE public.${STAGING} ENABLE ROW LEVEL SECURITY;`,
    `REVOKE ALL ON public.${STAGING} FROM anon, authenticated;`,
    `TRUNCATE public.${STAGING};`,
  ].join("\n"))
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = JSON.stringify(rows.slice(i, i + 200))
    await dbQuery(`INSERT INTO public.${STAGING} (row) SELECT jsonb_array_elements(${dollarQuote(chunk)}::jsonb);`)
  }
  const staged = Number((await dbQuery(`SELECT count(*)::int AS n FROM public.${STAGING};`))[0]?.n)
  if (staged !== rows.length) throw new Error(`staged ${staged} of ${rows.length} rows; IFMS rows left unchanged`)

  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))]
  console.log(`  Swapping ${rows.length} staged rows into bbmp_work_orders in one transaction...`)
  await dbQuery(swapSql(columns))
  const live = Number((await dbQuery("SELECT count(*)::int AS n FROM public.bbmp_work_orders WHERE data_source = 'ifms_direct';"))[0]?.n)
  if (live !== rows.length) throw new Error(`expected ${rows.length} IFMS rows after the swap, found ${live}`)
  await dbQuery(`TRUNCATE public.${STAGING};`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error("Fatal:", e); process.exit(1) })
}
