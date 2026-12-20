// Run after next build. Test what Next extracted, including host/query
// conditions, so a matcher change cannot silently disable a redirect.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { getMiddlewareRouteMatcher } from "next/dist/shared/lib/router/utils/middleware-route-matcher.js"
import { CITY_HOSTS, CITY_UI_PATHS } from "../lib/host-routing.ts"
import { OCMS_MERGE_REDIRECTS } from "../lib/india/generated/ocms-redirects.ts"

const manifest = new URL("../.next/server/functions-config-manifest.json", import.meta.url)
const match = getMiddlewareRouteMatcher(JSON.parse(readFileSync(manifest, "utf8")).functions["/_middleware"].matchers)
function runs(path, host = "kaun.city") {
  const url = new URL(path, "https://" + host)
  return match(url.pathname, { headers: { host } }, Object.fromEntries(url.searchParams))
}

test("ordinary national, Bengaluru, and infrastructure requests skip the proxy", () => {
  for (const path of ["/india", "/india/projects?state=29", "/india/projects/618581",
    "/india/c/29-25", "/india/c/29-25/opengraph-image", "/bengaluru/projects/road",
    "/api/health", "/api/db/rest/v1/rpc/ward_profile", "/_next/static/main.js", "/india-pc.geojson"]) {
    assert.equal(runs(path), false, path)
  }
})

test("city routing, preview overrides and cutover paths still run", () => {
  for (const city of CITY_HOSTS) {
    for (const host of [city + ".kaun.city", city + ".localhost:3000"]) {
      for (const path of ["/?ward=42", "/india", "/india/projects", "/india/c/29-25"]) {
        assert.equal(runs(path, host), true, host + path)
      }
      assert.equal(runs("/api/health", host), false)
    }
    assert.equal(runs("/india?host=" + city + ".localhost"), true)
  }
  for (const path of ["/", ...CITY_UI_PATHS, "/projects", "/projects/618581", "/c/29-25"]) {
    assert.equal(runs(path), true, path)
  }
})

test("all old project codes still reach the redirect handler", () => {
  for (const code of Object.keys(OCMS_MERGE_REDIRECTS)) {
    for (const prefix of ["ocms:", "ocms%3A", "%6fcms%3a"]) {
      const path = "/india/projects/" + prefix + code
      assert.equal(runs(path), true, path)
    }
  }
})
