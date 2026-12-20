import { checkRefresh, latestRefresh, refreshJobs, tenderFreshness } from "../apps/web/lib/refresh-health.ts"
// Runs with the existing GitHub CRON_SECRET; never prints credentials or user content.
const base = process.env.SITE_URL || "https://kaun.city"
const secret = process.env.CRON_SECRET
if (!secret) throw new Error("CRON_SECRET is missing")
const HOUR = 3600000
async function call(path, timeout = 15000) {
  const response = await fetch(new URL(path, base), {
    headers: { authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
  return response.json()
}
async function actions(path) {
  const res = await fetch("https://api.github.com/repos/kaun-city/kaun/actions/" + path, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${process.env.GH_TOKEN}` },
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error("GitHub HTTP " + res.status)
  return res.json()
}
let health = await call("/api/health")
let failed = false
for (const name of ["ingest-signals", "refresh-pulse"]) {
  const job = health.crons?.find(job => job.job === name)
  const lastAttempt = Date.parse(job?.last_attempt_at || "")
  if (job?.status === "stale" && (!Number.isFinite(lastAttempt) || Date.now() - lastAttempt > 20 * HOUR)) {
    try {
      const run = await call(`/api/${name}`, 70000)
      if (run.succeeded !== true) throw new Error(`${name}: unsuccessful processing stage`)
      console.log(`${name}: recovery completed`)
    } catch {
      console.error(`${name}: recovery failed; inspect runtime logs`)
      failed = true
    }
  }
}
health = await call("/api/health")
if (health.telegram?.configured) {
  try {
    const digest = health.crons?.find(job => job.job === "telegram-digest")
    if (digest?.status === "stale") {
      const delivered = await call("/api/telegram-digest", 35000)
      if (!delivered.ok) throw new Error("Digest failed")
      console.log("Telegram digest: recovery completed")
    }
    health = await call("/api/health")
    const params = new URLSearchParams({ mode: "health" })
    const now = Date.now()
    // Keep the result order stable so an unchanged incident sends no duplicates.
    for (const key of Object.keys(refreshJobs)) {
      try {
        const { workflow_runs: runs } = await actions(`workflows/refresh-${key}.yml/runs?branch=master&status=completed&per_page=30`)
        let issue = checkRefresh(key, runs, now) ?? (key === "kppp"
          ? tenderFreshness(health.tables?.find(t => t.table === "tenders")?.latest_at, now)
          : null)
        if (!issue && key === "india-roster") {
          const run = latestRefresh(key, runs)
          const { artifacts } = await actions(`runs/${run.id}/artifacts`)
          if (artifacts.some(a => a.name === "india-roster-attendance-review")) issue = "review"
        }
        if (issue) {
          console.warn(`::warning::${key} ${issue}. https://github.com/kaun-city/kaun/actions/workflows/refresh-${key}.yml`)
          params.set(key, issue)
        }
      } catch {
        console.warn(`::warning::Cannot verify ${key} refresh`)
        params.set(key, "unknown")
      }
    }
    const alert = await call("/api/telegram-digest?" + params, 35000)
    if (!alert.ok) throw new Error("Health alert failed")
  } catch {
    console.error("Telegram maintenance alert or digest failed")
    failed = true
  }
} else {
  console.error("::error::Telegram delivery is not configured. Check the Kaun production notification settings.")
  failed = true
}
console.log(`System health: ${health.status}`)
if (failed || health.status === "down") process.exitCode = 1
