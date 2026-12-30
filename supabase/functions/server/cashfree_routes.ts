import {
  cashfreeChecked, CashfreeError, cashfreeFail, cashfreeStatus, cashfreeUuid, reconcileCashfree, type Checkout,
} from "./cashfree_live.ts"
import { requireSignupOtp, SignupOtpError, signupOtpIdentity } from "./signup_otp.ts"

const tokenPattern = /^[a-f0-9-]{36}\.[a-f0-9-]{36}$/
const text = (value: unknown) => typeof value === "string" ? value : ""

export function registerCashfreeRoutes(app: any, prefix: string, deps: any) {
  const { adminClient, authenticatedUser, authenticatedAdmin, kv, ownerSubscription, checkRateLimit, deviceIdentifier,
    requestIdentifier, hashText, background, sendWelcomeEmail } = deps
  const table = "cashfree_live_checkouts"
  const guard = (path: string, action: (c: any, body: any) => Promise<any>) => {
    app.post(`${prefix}${path}`, async (c: any) => {
      try {
        if (!(await checkRateLimit(`cashfree:${path}`, requestIdentifier(c), 30, 60_000)))
          return c.json({ error: "Too many billing requests. Try again shortly." }, 429)
        let body
        try { body = await c.req.json() } catch { return c.json({ error: "Invalid request." }, 400) }
        if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid request." }, 400)
        return await action(c, body)
      } catch (error) {
        if (error instanceof CashfreeError || error instanceof SignupOtpError)
          return c.json({ error: error.message }, error.status)
        console.error("Cashfree route requires review", path, (error as { code?: string })?.code ?? "unknown")
        return c.json({ error: "Cashfree could not complete the request. If you already paid, contact support; do not pay again." }, 503)
      }
    })
  }
  const owner = async (c: any, input: unknown) => {
    const user = await authenticatedUser(c) ?? cashfreeFail(401, "A business-owner session is required.")
    const businessId = typeof input === "number" || typeof input === "string" ? Number(input) : 0
    if (!Number.isSafeInteger(businessId) || businessId < 1) cashfreeFail(400, "Choose a business.")
    const [business, profile, subscription] = await Promise.all([
      kv.get(`business:${businessId}`), kv.get(`profile:${user.id}`), ownerSubscription(user.id, businessId),
    ])
    if (business?._ownerId !== user.id || profile?.role !== "business") cashfreeFail(404, "Business not found.")
    return subscription
  }
  const byToken = async (c: any, db: any, token: unknown) => {
    if (typeof token !== "string" || !tokenPattern.test(token)) return cashfreeFail(404, "Pending signup was not found.")
    const device = deviceIdentifier(c)
    const pending = cashfreeChecked(await db.from(table).select("*").eq("token_hash", await hashText(token)).maybeSingle()) as Checkout | null
    if (!pending?.signup || !device || pending.signup.device !== await hashText(device))
      return cashfreeFail(404, "Pending signup was not found on this device. If you paid, contact support with your receipt.")
    return { pending, signup: pending.signup, device }
  }
  for (const path of [
    "/cashfree/business-signup/preflight", "/cashfree/business-signup/resume",
    "/cashfree/subscription/checkout", "/cashfree/subscription/resume",
  ]) {
    app.post(`${prefix}${path}`, (c: any) => c.json({ error: "Online Perklyn plan checkout has been retired." }, 410))
  }

  app.get(`${prefix}/admin/cashfree-status`, async (c: any) => {
    if (!(await authenticatedAdmin(c))) return c.json({ error: "Admin session expired." }, 401)
    const db = adminClient()
    const review = cashfreeChecked(await db.from(table).select("merchant_id,kind,created_at")
      .eq("review_required", true).order("created_at", { ascending: false }).limit(20))
    return c.json({ checkoutEnabled: false, review })
  })

  guard("/cashfree/business-signup/status", async (c, body) => {
    const db = adminClient()
    const { pending, signup } = await byToken(c, db, body.token)
    if (pending.subscription_id) return c.json({ status: "consumed" })
    const state = await cashfreeStatus(db, pending)
    return c.json({ ...state, ...(state.status === "paid" ? { ownerName: signup.name, businessName: signup.businessName,
      email: signup.email, phone: signup.phone } : {}) })
  })
  guard("/cashfree/business-signup/complete", async (c, body) => {
    const db = adminClient()
    const { pending, signup, device } = await byToken(c, db, body.token)
    if (pending.subscription_id) return c.json({ completed: true })
    const { status } = await cashfreeStatus(db, pending)
    if (status !== "paid") cashfreeFail(409, `A current verified payment is required. Contact support with ${pending.merchant_id}.`)
    const password = text(body.password)
    if (password.length < 10 || password.length > 128) cashfreeFail(400, "Use a password between 10 and 128 characters.")
    const identity = async () => cashfreeChecked(await db.rpc("perklyn_cashfree_signup_identity", { p_signup: pending.id })) as string | null
    let userId = await identity()
    if (!userId) {
      await requireSignupOtp(db, signupOtpIdentity("business", signup.phone, signup.email, device), body.emailChallengeId, body.emailCode)
      const { data } = await db.auth.admin.createUser({
        email: signup.email, password, email_confirm: true,
        app_metadata: { perklyn_cashfree_signup: pending.id },
        user_metadata: { role: "business", name: signup.name, phone: signup.phone,
          businessName: signup.businessName, signupMethod: "cashfree" },
      })
      userId = data?.user?.id ?? await identity()
    }
    if (!userId) return cashfreeFail(409, `Could not finish signup. Contact support with ${pending.merchant_id}; do not pay again.`)
    cashfreeChecked(await db.rpc("perklyn_complete_cashfree_signup", {
      p_checkout: pending.id, p_user: userId, p_device_key: `signup-device:${signup.device}`,
    }))
    background(sendWelcomeEmail({ userId, name: signup.name, email: signup.email, role: "business" }))
    return c.json({ completed: true })
  })

  const ownedAttempt = async (c: any, body: any, db: any, cancel = false) => {
    const subscription = await owner(c, body.businessId)
    if (!subscription) return null
    let query = db.from(table).select("*").eq("subscription_id", subscription.id).order("created_at", { ascending: false }).limit(1)
    if (cancel) query = query.eq("kind", "subscription")
    else if (cashfreeUuid.test(text(body.attemptId))) query = query.eq("id", body.attemptId)
    else query = query.eq("closed", false)
    return cashfreeChecked(await query.maybeSingle()) as Checkout | null
  }
  guard("/cashfree/subscription/status", async (c, body) => {
    const db = adminClient()
    const attempt = await ownedAttempt(c, body, db)
    return c.json(attempt ? await cashfreeStatus(db, attempt) : { status: "none" })
  })
  guard("/cashfree/subscription/cancel", async (c, body) => {
    const db = adminClient()
    const attempt = await ownedAttempt(c, body, db, true)
    if (!attempt) return cashfreeFail(404, "Cashfree renewal was not found.")
    if (!attempt.closed) await reconcileCashfree(db, attempt, { cancel: true })
    return c.json({ cancelled: true })
  })
}
