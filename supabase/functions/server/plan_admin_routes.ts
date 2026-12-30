import type { Context, Hono } from "npm:hono@4.13.14"
import { catalogPlan, planFeatures, readPlanSettings, subscriptionCatalog } from "./subscription_catalog.ts"

export function registerPlanAdminRoutes(app: Hono, prefix: string, deps: any) {
  const { adminClient, authenticatedAdmin, authenticatedUser, checkRateLimit, cleanText, kv,
    effectiveSubscriptionAccess, subscriptionResponse, businessStatus, validUuid } = deps
  const session = async (c: Context) => {
    const admin = await authenticatedAdmin(c)
    if (!admin) return c.json({ error: "Admin session expired." }, 401)
    if (!(await checkRateLimit("admin-api", admin.tokenHash, 120, 60_000)))
      return c.json({ error: "Too many admin requests. Try again shortly." }, 429)
    return null
  }
  const databaseError = (c: Context) => c.json({ error: "Unable to access plan or support settings. Check that the latest database migration is applied." }, 503)
  const businessId = (c: Context) => {
    const id = Number(c.req.param("id"))
    return Number.isSafeInteger(id) && id > 0 ? id : 0
  }
  const supportTable = () => adminClient().from("business_support_requests")
  const rows = "id,kind,subject,message,reply,status,created_at,updated_at"

  app.get(`${prefix}/admin/plans`, async (c) => {
    const errorResponse = await session(c)
    if (errorResponse) return errorResponse
    const { data, error } = await adminClient().from("subscription_tiers")
      .select("*").in("slug", subscriptionCatalog.map((plan) => plan.slug)).order("sort_order")
    const plans = (data ?? []).map(readPlanSettings)
    if (error || plans.length !== subscriptionCatalog.length || plans.some((plan: unknown) => !plan)) return databaseError(c)
    return c.json({ plans })
  })

  app.put(`${prefix}/admin/plans/:slug`, async (c) => {
    const errorResponse = await session(c)
    if (errorResponse) return errorResponse
    const slug = c.req.param("slug")
    if (!catalogPlan(slug)) return c.json({ error: "Plan not found." }, 404)
    const input = await c.req.json().catch(() => null)
    const validAmount = (n: number) => Number.isSafeInteger(n) && n >= 100 && n <= 100_000_000
    if (!input || !validAmount(input.monthly) || !validAmount(input.annual) ||
      !Number.isInteger(input.supportLimit) || input.supportLimit < 0 || input.supportLimit > 100 ||
      !Array.isArray(input.entitlements) || input.entitlements.length > Object.keys(planFeatures).length ||
      input.entitlements.some((key: unknown) => typeof key !== "string" || !Object.hasOwn(planFeatures, key)))
      return c.json({ error: "Enter valid INR prices, a support allowance from 0 to 100, and supported features." }, 400)
    const { data, error } = await adminClient().from("subscription_tiers").update({
      draft_monthly_paise: input.monthly, draft_annual_paise: input.annual,
      entitlements: ["loyalty", ...new Set(input.entitlements)], monthly_support_limit: input.supportLimit,
      updated_at: new Date().toISOString(),
    }).eq("slug", slug).select("*").single()
    const plan = readPlanSettings(data)
    if (error || !plan) return databaseError(c)
    return c.json({ plan })
  })

  app.put(`${prefix}/admin/businesses/:id/features`, async (c) => {
    const errorResponse = await session(c)
    if (errorResponse) return errorResponse
    const id = businessId(c)
    if (!id || !(await kv.get(`business:${id}`))) return c.json({ error: "Business not found." }, 404)
    const input = await c.req.json().catch(() => null)
    const limit = input?.monthlySupportLimit
    const feature = input?.feature
    const editAllowance = Number.isInteger(limit) && limit >= 0 && limit <= 100 && feature === undefined
    const editFeature = typeof feature === "string" && Object.hasOwn(planFeatures, feature) &&
      typeof input.enabled === "boolean" && limit === undefined
    if (!editFeature && !editAllowance) return c.json({ error: "Choose Yes or No for a valid feature, or enter a monthly allowance from 0 to 100." }, 400)
    const status = await businessStatus(id)
    const access = await effectiveSubscriptionAccess(id, undefined, status)
    if (!access.exempt) return c.json({ error: "This business is managed by its subscription. Edit the plan in Admin → Payments instead." }, 409)
    const features = new Set<string>(access.entitlements)
    if (editFeature) {
      if (input.enabled) features.add(feature)
      else features.delete(feature)
    }
    const next = {
      ...status, businessId: id,
      featureEntitlements: Object.keys(planFeatures).filter((key) => features.has(key)),
      billingEnabled: features.has("billing"),
      accountsEnabled: features.has("accounts"),
      monthlySupportLimit: editAllowance ? limit : access.monthlySupportLimit,
      updatedAt: new Date().toISOString(),
    }
    await kv.set(`business-status:${id}`, next)
    return c.json({ subscription: subscriptionResponse(await effectiveSubscriptionAccess(id, undefined, next)) })
  })

  const monthStart = () => {
    const indiaOffset = 330 * 60_000
    const nowInIndia = new Date(Date.now() + indiaOffset)
    return new Date(Date.UTC(nowInIndia.getUTCFullYear(), nowInIndia.getUTCMonth(), 1) - indiaOffset).toISOString()
  }
  const ownerAccess = async (c: Context) => {
    const user = await authenticatedUser(c)
    if (!user) return { response: c.json({ error: "Unauthorized." }, 401) }
    const id = businessId(c)
    const merchant = id ? await kv.get(`business:${id}`) : null
    if (merchant?._ownerId !== user.id) return { response: c.json({ error: "Business not found." }, 404) }
    const status = await businessStatus(id)
    const access = await effectiveSubscriptionAccess(id, undefined, status)
    const canSubmit = !status.paused && access.active
    return { id, user, limit: canSubmit ? access.monthlySupportLimit : 0,
      custom: canSubmit && access.entitlements.includes("custom") }
  }
  const ownerPath = `${prefix}/business/:id/support-requests`
  app.get(ownerPath, async (c) => {
    const access = await ownerAccess(c)
    if (access.response) return access.response
    const { id, user, limit, custom } = access
    const forOwner = () => supportTable().select(rows).eq("business_id", id).eq("owner_user_id", user.id)
    const [result, usage] = await Promise.all([
      forOwner().order("created_at", { ascending: false }).limit(50),
      supportTable().select("id", { count: "exact", head: true }).eq("business_id", id)
        .eq("owner_user_id", user.id).eq("kind", "support").gte("created_at", monthStart()),
    ])
    if (result.error || usage.error) return databaseError(c)
    return c.json({ requests: result.data, limit, used: usage.count ?? 0, custom })
  })
  app.post(ownerPath, async (c) => {
    const access = await ownerAccess(c)
    if (access.response) return access.response
    const { id, user, limit, custom } = access
    if (!(await checkRateLimit("support-submit", user.id, 10, 60_000)))
      return c.json({ error: "Too many requests. Try again shortly." }, 429)
    const input = await c.req.json().catch(() => null)
    const subject = cleanText(input?.subject, 120)
    const message = cleanText(input?.message, 3000)
    if (!subject || !message || !["support", "custom"].includes(input?.kind))
      return c.json({ error: "Enter a subject and message." }, 400)
    if (input.kind === "custom" ? !custom : limit < 1)
      return c.json({ error: "This request is not included with your current access." }, 403)
    const { data, error } = await adminClient().rpc("perklyn_submit_business_support", {
      p_business: id, p_owner: user.id, p_kind: input.kind, p_subject: subject, p_message: message, p_limit: limit,
    })
    if (error) return databaseError(c)
    if (!data) return c.json({ error: "This month’s support allowance has been used." }, 409)
    return c.json({ submitted: true }, 201)
  })

  const adminPath = `${prefix}/admin/businesses/:id/support-requests`
  app.get(adminPath, async (c) => {
    const errorResponse = await session(c)
    if (errorResponse) return errorResponse
    const id = businessId(c)
    if (!id || !(await kv.get(`business:${id}`))) return c.json({ error: "Business not found." }, 404)
    const status = c.req.query("status") === "resolved" ? "resolved" : "open"
    const page = Math.min(Math.max(0, Number(c.req.query("page")) || 0), 1000) | 0
    const { data, error } = await supportTable().select(rows).eq("business_id", id).eq("status", status)
      .order("created_at", { ascending: false }).order("id").range(page * 20, page * 20 + 20)
    if (error) return databaseError(c)
    return c.json({ requests: data.slice(0, 20), more: data.length > 20 })
  })
  app.put(`${adminPath}/:requestId`, async (c) => {
    const errorResponse = await session(c)
    if (errorResponse) return errorResponse
    const id = businessId(c)
    const requestId = c.req.param("requestId")
    if (!id || !validUuid(requestId)) return c.json({ error: "Request not found." }, 404)
    const input = await c.req.json().catch(() => null)
    if (!["open", "resolved"].includes(input?.status) || typeof input?.reply !== "string" || input.reply.length > 3000)
      return c.json({ error: "Enter a valid response and status." }, 400)
    const { data, error } = await supportTable().update({
      status: input.status, reply: cleanText(input.reply, 3000), updated_at: new Date().toISOString(),
    }).eq("business_id", id).eq("id", requestId).select("id").maybeSingle()
    if (error) return databaseError(c)
    if (!data) return c.json({ error: "Request not found." }, 404)
    return c.json({ saved: true })
  })
}
