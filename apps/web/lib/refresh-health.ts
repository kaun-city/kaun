// Keys match .github/workflows/refresh-<key>.yml. Allow for GitHub scheduling
// delays before a missed run becomes an incident.
export const refreshJobs = {
  pulse: ["CityPulse", 2],
  kppp: ["Karnataka tenders", 9],
  ifms: ["BBMP work orders", 9],
  "india-roster": ["MP roster and attendance", 9],
  "tenders-bids": ["Tender awards", 9],
  "india-wiki": ["India wiki", 9],
  "wiki-wards": ["Ward wiki", 9],
  grievances: ["Grievances", 35],
  // The final BBMP archive is manual only. A failed import still needs attention.
  "trade-licenses": ["Trade licences", null],
  sakala: ["Sakala", 35],
  "india-mospi": ["Central projects", 35],
  "india-mplads": ["MPLADS", 35],
} as const

type Run = { event: string; display_title: string; created_at: string; conclusion: string | null }
export type RefreshJob = keyof typeof refreshJobs
export type Problem = "failed" | "overdue" | "unknown" | "review"
export type Problems = Partial<Record<RefreshJob, Problem>>

export function latestRefresh<T extends Run>(key: RefreshJob, runs: T[]) {
  // A successful dry run or partial backfill must never clear a failed refresh.
  return runs.find(run => run.event === "schedule" ||
    (run.event === "workflow_dispatch" && run.display_title === "Full refresh / " + key))
}

export function checkRefresh(key: RefreshJob, runs: Run[], now: number): Problem | null {
  const latest = latestRefresh(key, runs)
  const days = refreshJobs[key][1]
  if (!latest) return days === null ? null : "overdue"
  const start = Date.parse(latest.created_at)
  if (!Number.isFinite(start)) return "unknown"
  if (days !== null && now - start > days * 86400000) return "overdue"
  return latest.conclusion === "success" ? null : "failed"
}

// The publisher date is independent evidence of a stuck tender feed even if
// the runner still reports success. Allow two complete weekly cycles.
export function tenderFreshness(latest: string | undefined, now: number): Problem | null {
  const at = Date.parse(latest ?? "")
  if (!Number.isFinite(at) || at > now + 86400000) return "unknown"
  return now - at > 15 * 86400000 ? "overdue" : null
}

export function refreshSummary(problems: Problems) {
  const lines: string[] = []
  for (const key of Object.keys(refreshJobs) as RefreshJob[]) {
    const status = problems[key]
    if (status === "review") lines.push("MP attendance — conflicting records held for review")
    else if (status) lines.push(refreshJobs[key][0] + " — " + status)
  }
  return lines
}

export function healthNotice(health: string, stale: string[], problems: Problems, lastState?: string) {
  const lines = refreshSummary(problems)
  const state = JSON.stringify({ health, stale: [...stale].sort(), refresh: problems })
  const healthy = health === "healthy" && !lines.length && !stale.length
  const quiet = state === lastState || (!lastState && healthy)
  const needsCheck = health !== "healthy" || stale.length > 0 || Object.values(problems).includes("unknown")
  const manual = problems["trade-licenses"] === "failed"
  const message = healthy ? "✅ Kaun checks are healthy again. No action needed." : [
    "⚠️ Kaun maintenance",
    health !== "healthy" ? "Site health — " + health : "",
    stale.length ? "Overdue daily jobs — " + stale.join(", ") : "",
    ...lines,
    needsCheck ? "Please check site availability and the maintenance run." : "",
    manual ? "Please review the failed trade archive import. It has no scheduled retry." : "",
    !needsCheck && !manual ? "The site is up. No manual rerun needed. Check the source if this persists." : "",
    "https://github.com/kaun-city/kaun/actions",
  ].filter(Boolean).join("\n")
  return { state, message: quiet ? null : message }
}
