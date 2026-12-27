import { afterEach, describe, expect, it, vi } from "vitest"
import { createWorkerRequest } from "./supabase"

vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({}) }))
vi.mock("../utils/supabase/info", () => ({ projectId: "test-project", publicAnonKey: "test-public-credential" }))

const fixtureToken = "w".repeat(43)
const reply = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
const headersOf = (fetch: ReturnType<typeof vi.fn>, call: number) =>
  new Headers(fetch.mock.calls[call][1].headers)

afterEach(() => vi.unstubAllGlobals())

describe("worker requests through Supabase", () => {
  it("retries a gateway rejection using the public credential and the same worker token and operation", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ code: "UNAUTHORIZED_INVALID_JWT_FORMAT", message: "Auth header is not 'Bearer {token}'" }, 401))
      .mockResolvedValueOnce(reply({ ok: true }))
      .mockResolvedValueOnce(reply({ business: { id: 10, name: "Fixture" } }))
    vi.stubGlobal("fetch", fetch)
    const ended = vi.fn()
    const request = createWorkerRequest(fixtureToken, ended)
    await expect(request("/adjust-points", { method: "POST", body: JSON.stringify({ businessId: 10, delta: 1 }) })).resolves.toEqual({ ok: true })
    expect(headersOf(fetch, 0).get("Authorization")).toBe(`Worker ${fixtureToken}`)
    expect(headersOf(fetch, 1).get("Authorization")).toBe("Bearer test-public-credential")
    expect(headersOf(fetch, 1).get("X-Worker-Session")).toBe(fixtureToken)
    expect(headersOf(fetch, 1).get("X-Worker-Operation")).toBe(headersOf(fetch, 0).get("X-Worker-Operation"))
    await expect(request("/worker/session")).resolves.toMatchObject({ business: { id: 10 } })
    expect(headersOf(fetch, 2).get("X-Worker-Session")).toBe(fixtureToken)
    expect(ended).not.toHaveBeenCalled()
  })

  it("does not retry a Perklyn session rejection as a gateway error", async () => {
    const fetch = vi.fn().mockResolvedValue(reply({ code: "WORKER_SESSION_ENDED", error: "Sign in again." }, 401))
    vi.stubGlobal("fetch", fetch)
    const ended = vi.fn()
    await expect(createWorkerRequest(fixtureToken, ended)("/worker/session")).rejects.toThrow("Sign in again.")
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(ended).toHaveBeenCalledWith("Sign in again.")
  })
})
