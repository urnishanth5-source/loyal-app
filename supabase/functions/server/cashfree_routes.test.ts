import { describe, expect, it, vi } from "vitest"
import { registerCashfreeRoutes } from "./cashfree_routes"
import { cashfreeStatus, reconcileCashfree } from "./cashfree_live"

vi.mock("./cashfree_live", async (importOriginal) => ({
  ...await importOriginal<typeof import("./cashfree_live")>(),
  cashfreeStatus: vi.fn(),
  reconcileCashfree: vi.fn(),
}))

const attempt = { id: "past-attempt", kind: "subscription", closed: false }
const status = { attemptId: attempt.id, kind: attempt.kind, status: "authorized" }

function routes() {
  const handlers = new Map<string, (context: unknown) => Response | Promise<Response>>()
  const register = (path: string, handler: (context: unknown) => Response | Promise<Response>) => handlers.set(path, handler)
  const query = {
    select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: attempt }),
  }
  const adminClient = vi.fn(() => ({ from: () => query }))
  const authenticatedUser = vi.fn().mockResolvedValue({ id: "owner" })
  registerCashfreeRoutes({ get: register, post: register }, "/server", {
    adminClient, authenticatedUser,
    kv: { get: async (key: string) => key === "business:1" ? { _ownerId: "owner" } : { role: "business" } },
    ownerSubscription: async () => ({ id: "existing-subscription" }),
    checkRateLimit: async () => true,
    requestIdentifier: () => "test",
  })
  const post = async (path: string) => {
    const handler = handlers.get(`/server${path}`)
    if (!handler) throw new Error(`Missing route ${path}`)
    return await handler({
      req: { json: async () => ({ businessId: 1 }) },
      json: (body: unknown, status = 200) => Response.json(body, { status }),
    })
  }
  return { post, adminClient, authenticatedUser, query }
}

describe("retired Cashfree checkout", () => {
  it.each([
    "/cashfree/business-signup/preflight",
    "/cashfree/business-signup/resume",
    "/cashfree/subscription/checkout",
    "/cashfree/subscription/resume",
  ])("rejects %s without touching the database", async (path) => {
    const { post, adminClient } = routes()
    expect((await post(path)).status).toBe(410)
    expect(adminClient).not.toHaveBeenCalled()
  })

  it("still checks a previously started payment for its owner", async () => {
    vi.mocked(cashfreeStatus).mockResolvedValue({ ...status, kind: "subscription", reference: "past-reference" })
    const { post, query } = routes()
    const result = await post("/cashfree/subscription/status")
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject(status)
    expect(query.eq).toHaveBeenCalledWith("subscription_id", "existing-subscription")
  })

  it("still allows the owner to cancel an existing mandate", async () => {
    const { post } = routes()
    const result = await post("/cashfree/subscription/cancel")
    expect(await result.json()).toEqual({ cancelled: true })
    expect(reconcileCashfree).toHaveBeenCalledWith(expect.anything(), attempt, { cancel: true })
  })
})
