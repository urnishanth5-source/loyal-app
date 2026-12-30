import { Hono } from "npm:hono@4.13.14"
import { registerPlanAdminRoutes } from "./plan_admin_routes.ts"
import { resolveSubscriptionAccess } from "./subscription_access.ts"

const expectStatus = async (result: Promise<Response> | Response, status: number) => {
  const response = await result
  if (response.status !== status) throw new Error(`Expected ${status}, got ${response.status}: ${await response.text()}`)
  return response
}

Deno.test("Plan and support writes enforce admin sessions, ownership and monthly allowances", async () => {
  const app = new Hono()
  let remaining = 1
  let canRequestCustom = false
  let paused = false
  registerPlanAdminRoutes(app, "/test", {
    authenticatedAdmin: (c: any) => c.req.header("X-Admin-Token") === "admin" ? { tokenHash: "admin" } : null,
    authenticatedUser: (c: any) => {
      const id = c.req.header("X-Test-Owner")
      return id ? { id } : null
    },
    checkRateLimit: () => true,
    cleanText: (value: unknown, length: number) => String(value ?? "").trim().slice(0, length),
    validUuid: (value: string) => value === "123",
    kv: { get: (key: string) => key === "business:9" ? { _ownerId: "owner" } : null },
    businessStatus: () => ({ paused }),
    effectiveSubscriptionAccess: () => ({
      active: true, exempt: false, entitlements: canRequestCustom ? ["custom"] : [],
      monthlySupportLimit: 2,
    }),
    adminClient: () => ({
      rpc: (name: string, args: Record<string, unknown>) => {
        if (name === "perklyn_publish_cashfree_plan") return { data: {
          slug: args.p_slug, name: "Base", description: "", draft_monthly_paise: args.p_monthly,
          draft_annual_paise: args.p_annual, monthly_support_limit: args.p_support, entitlements: args.p_features,
        } }
        if (name !== "perklyn_submit_business_support" || args.p_owner !== "owner" ||
            args.p_business !== 9 || args.p_limit !== 2) throw new Error("Unexpected support submission")
        return { data: args.p_kind === "custom" || --remaining >= 0 }
      },
      from: (table: string) => {
        if (table !== "subscription_tiers") throw new Error("Unexpected database call")
        return { update: (row: object) => ({ eq: (_column: string, slug: string) => ({ select: () => ({
          single: () => ({ data: { ...row, slug, name: "Base", description: "" } }),
        }) }) }) }
      },
    }),
  })
  const request = (path: string, method: string, body: unknown, headers?: Record<string, string>) =>
    app.request(`/test${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) })
  const owner = { "X-Test-Owner": "owner" }
  const admin = { "X-Admin-Token": "admin" }
  const support = "/business/9/support-requests"
  const ticket = { kind: "support", subject: "Need help", message: "Billing question." }
  const plan = { monthly: 34900, annual: 269900, supportLimit: 2, entitlements: ["rfid"] }
  await expectStatus(request("/admin/plans/starter", "PUT", plan, owner), 401)
  await expectStatus(request("/admin/plans/starter", "PUT", { ...plan, entitlements: ["unknown"] }, admin), 400)
  const saved = await expectStatus(request("/admin/plans/starter", "PUT", plan, admin), 200)
  if ((await saved.json()).plan.monthly !== 34900) throw new Error("Saved price was not returned")
  await expectStatus(request("/admin/businesses/9/support-requests/123", "PUT", { status: "resolved", reply: "Done" }, owner), 401)
  await expectStatus(request(support, "POST", ticket), 401)
  await expectStatus(request(support, "POST", ticket, { "X-Test-Owner": "other" }), 404)
  await expectStatus(request(support, "POST", ticket, owner), 201)
  await expectStatus(request(support, "POST", ticket, owner), 409)
  await expectStatus(request(support, "POST", { ...ticket, kind: "custom" }, owner), 403)
  canRequestCustom = true
  await expectStatus(request(support, "POST", { ...ticket, kind: "custom" }, owner), 201)
  paused = true
  await expectStatus(request(support, "POST", { ...ticket, kind: "custom" }, owner), 403)
})

Deno.test("Only admins can change payment-exempt businesses, and a verified tier overrides manual settings", async () => {
  const app = new Hono()
  const merchants = new Set(["business:9", "business:10"])
  const statuses = new Map<number, { paused: boolean; billingEnabled: boolean; accountsEnabled: boolean }>([
    [9, { paused: false, billingEnabled: true, accountsEnabled: false }],
  ])
  const subscriptions = new Map<number, unknown>()
  const businessStatus = (id: number) => statuses.get(id) ?? { paused: false, billingEnabled: true, accountsEnabled: true }
  registerPlanAdminRoutes(app, "/test", {
    authenticatedAdmin: (c: any) => c.req.header("X-Admin-Token") === "admin" ? { tokenHash: "admin" } : null,
    checkRateLimit: () => true,
    kv: {
      get: (key: string) => merchants.has(key) ? { _ownerId: "owner" } : null,
      set: (key: string, value: ReturnType<typeof businessStatus>) => statuses.set(Number(key.split(":")[1]), value),
    },
    businessStatus,
    effectiveSubscriptionAccess: (id: number, _feature: undefined, status: ReturnType<typeof businessStatus>) =>
      resolveSubscriptionAccess(subscriptions.get(id), undefined, Date.now(), status ?? businessStatus(id)),
    subscriptionResponse: (access: unknown) => access,
  })
  const put = (id: number, body: unknown, admin = true) => app.request(`/test/admin/businesses/${id}/features`, {
    method: "PUT", headers: { "Content-Type": "application/json", ...(admin ? { "X-Admin-Token": "admin" } : {}) },
    body: JSON.stringify(body),
  })
  await expectStatus(put(9, { feature: "rfid", enabled: false }, false), 401)
  await expectStatus(put(11, { feature: "rfid", enabled: false }), 404)
  await expectStatus(put(9, { feature: "loyalty", enabled: false }), 400)
  const changed = await (await expectStatus(put(9, { feature: "rfid", enabled: false }), 200)).json()
  if (changed.subscription.entitlements.includes("rfid") || changed.subscription.entitlements.includes("accounts") ||
      !changed.subscription.entitlements.includes("billing")) throw new Error("Unexpected business feature settings")
  const allowance = await (await expectStatus(put(9, { monthlySupportLimit: 6 }), 200)).json()
  if (allowance.subscription.monthlySupportLimit !== 6 ||
      allowance.subscription.entitlements.includes("rfid") || statuses.has(10)) throw new Error("Manual change was not business-specific")
  subscriptions.set(9, { payment_required: true, status: "active", dodo_subscription_id: "sub_9",
    current_period_end: new Date(Date.now() + 86_400_000).toISOString(),
    subscription_tiers: { entitlements: ["loyalty", "rfid"], monthly_support_limit: 2 } })
  await expectStatus(put(9, { feature: "rfid", enabled: false }), 409)
  const effective = resolveSubscriptionAccess(subscriptions.get(9), "rfid", Date.now(), businessStatus(9))
  if (!effective.active || effective.monthlySupportLimit !== 2) throw new Error("Verified plan did not take precedence")
})
