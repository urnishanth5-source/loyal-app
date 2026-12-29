import { Buffer } from "node:buffer"
import { describe, expect, it } from "vitest"
import { STAGING_PROJECT_REF, STAGING_SUPABASE_URL } from "../supabase/functions/server/staging_target"
import { requireStagingAnonKey, stagingVercelOutput } from "./build_config"

// Inert, unsigned JWT-shaped data for testing claim parsing only.
const fixture = (claims: Record<string, unknown> = {}, signature = "x".repeat(43)) =>
  [Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
    Buffer.from(JSON.stringify({ role: "anon", ref: STAGING_PROJECT_REF, exp: 200, ...claims })).toString("base64url"),
    signature].join(".")

describe("staging build isolation", () => {
  it("requires an unexpired staging-only legacy public key", () => {
    expect(requireStagingAnonKey(fixture(), 100)).toBe(fixture())
    for (const input of [undefined, "", "sb_publishable_not_a_legacy_key", fixture({ ref: "alndspqybhpvejbsnqnk" }),
      fixture({ role: "service_role" }), fixture({ exp: 99 }), fixture({}, "")]) {
      expect(() => requireStagingAnonKey(input, 100)).toThrow(/VITE_STAGING_SUPABASE_ANON_KEY/)
    }
  })

  it("protects all staging routes from indexing and denies the production backend in CSP", () => {
    const config = stagingVercelOutput({ "Content-Security-Policy": "https://alndspqybhpvejbsnqnk.supabase.co" }, ["/admin"])
    const headers = config.routes[0].headers
    expect(headers?.["X-Robots-Tag"]).toBe("noindex, nofollow, noarchive")
    expect(headers?.["Content-Security-Policy"]).toContain(STAGING_SUPABASE_URL)
    expect(headers?.["Content-Security-Policy"]).not.toContain("alndspqybhpvejbsnqnk")
    expect(config.routes).toContainEqual({ src: "/admin/?", dest: "/index.html" })
  })
})
