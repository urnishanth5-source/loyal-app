import {
  cashfreeChecked, cashfreeCheckoutPrice, cashfreeEnabled, CashfreeError, cashfreeFail,
  cashfreeKind, cashfreeOwnerEnabled, cashfreeStatus, cashfreeUuid, launchCashfree, reconcileCashfree, type Checkout,
} from "./cashfree_live.ts"
import { requireSignupOtp, SignupOtpError, signupOtpIdentity } from "./signup_otp.ts"

const tokenPattern = /^[a-f0-9-]{36}\.[a-f0-9-]{36}$/
const mobile = (phone: string) => phone.replace(/^91(?=\d{10}$)/, "")
const indianPhone = (phone: string) => /^[6-9]\d{9}$/.test(mobile(phone))
const emailValid = (email: string) => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
const text = (value: unknown) => typeof value === "string" ? value : ""
const unavailable = () => cashfreeFail(503, "Online checkout is unavailable right now.")

export function registerCashfreeRoutes(app: any, prefix: string, deps: any) {
  const { adminClient, authenticatedUser, authenticatedAdmin, kv, ownerSubscription, checkRateLimit, deviceIdentifier, normalizePhone,
    requestIdentifier, cleanText, hashText, loadTierPrice, background, sendWelcomeEmail } = deps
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
  const price = async (value: unknown) => {
    if (!cashfreeUuid.test(text(value))) cashfreeFail(400, "Choose an available business plan.")
    let result
    try { result = await loadTierPrice(value) } catch { return cashfreeFail(409, "The selected plan is no longer available.") }
    if (!cashfreeCheckoutPrice(result)) cashfreeFail(409, "The selected INR amount cannot be offered at checkout.")
    return result
  }
  const owner = async (c: any, input: unknown) => {
    const user = await authenticatedUser(c) ?? cashfreeFail(401, "A business-owner session is required.")
    const businessId = typeof input === "number" || typeof input === "string" ? Number(input) : 0
    if (!Number.isSafeInteger(businessId) || businessId < 1) cashfreeFail(400, "Choose a business.")
    const [business, profile, subscription] = await Promise.all([
      kv.get(`business:${businessId}`), kv.get(`profile:${user.id}`), ownerSubscription(user.id, businessId),
    ])
    if (business?._ownerId !== user.id || profile?.role !== "business") cashfreeFail(404, "Business not found.")
    const customer = { id: user.id, name: cleanText(profile.name || business.name || "Perklyn business", 100),
      email: text(user.email).trim().toLowerCase(), phone: mobile(normalizePhone(text(profile.phone))) }
    return { businessId, user, subscription, customer }
  }
  const byToken = async (c: any, db: any, token: unknown) => {
    if (typeof token !== "string" || !tokenPattern.test(token)) return cashfreeFail(404, "Pending signup was not found.")
    const device = deviceIdentifier(c)
    const pending = cashfreeChecked(await db.from(table).select("*").eq("token_hash", await hashText(token)).maybeSingle()) as Checkout | null
    if (!pending?.signup || !device || pending.signup.device !== await hashText(device))
      return cashfreeFail(404, "Pending signup was not found on this device. If you paid, contact support with your receipt.")
    return { pending, signup: pending.signup, device }
  }
  const signupCustomer = (a: Checkout, signup: NonNullable<Checkout["signup"]>) =>
    ({ id: a.id, name: signup.name.slice(0, 100), email: signup.email, phone: mobile(signup.phone) })

  app.get(`${prefix}/admin/cashfree-status`, async (c: any) => {
    if (!(await authenticatedAdmin(c))) return c.json({ error: "Admin session expired." }, 401)
    const db = adminClient()
    const review = cashfreeChecked(await db.from(table).select("merchant_id,kind,created_at")
      .eq("review_required", true).order("created_at", { ascending: false }).limit(20))
    return c.json({ checkoutEnabled: cashfreeEnabled(), pilot: Deno.env.get("CASHFREE_CHECKOUT_ENABLED") === "pilot", review })
  })

  guard("/cashfree/business-signup/preflight", async (c, body) => {
    if (!cashfreeEnabled()) unavailable()
    const token = text(body.token)
    const requestId = token.split(".")[0]
    const device = deviceIdentifier(c)
    const kind = body.kind
    if (!tokenPattern.test(token) || !token.split(".").every(part => cashfreeUuid.test(part)) || !device || !cashfreeKind(kind))
      cashfreeFail(400, "Signup could not be verified. Refresh and try again.")
    const db = adminClient()
    const tokenHash = await hashText(token)
    const existing = cashfreeChecked(await db.from(table).select("*").eq("token_hash", tokenHash).maybeSingle()) as Checkout | null
    if (existing) {
      const { pending, signup } = await byToken(c, db, token)
      return c.json(await launchCashfree(db, pending, signupCustomer(pending, signup)))
    }
    const name = cleanText(body.name, 120)
    const businessName = cleanText(body.businessName, 160)
    const email = text(body.email).trim().toLowerCase()
    const rawPhone = normalizePhone(text(body.phone))
    const phone = `91${mobile(rawPhone)}`
    if (!name || !businessName || !emailValid(email) || !indianPhone(rawPhone))
      cashfreeFail(400, "Enter your business name, name, email, and Indian mobile number.")
    if (!(await checkRateLimit("cashfree-signup-phone", phone, 5, 3600_000)) ||
      !(await checkRateLimit("cashfree-signup-device", device, 12, 3600_000)))
      cashfreeFail(429, "Too many signup attempts. Try again later.")
    const deviceHash = await hashText(device)
    if ((await kv.get(`signup-device:${deviceHash}`))?.accountIds?.length >= 5)
      cashfreeFail(429, "This device has reached its account limit.")
    const tier = await price(body.tierPriceId)
    const signup = { name, businessName, email, phone, device: deviceHash }
    const a = cashfreeChecked(await db.rpc("perklyn_reserve_cashfree_live", {
      p_request: requestId, p_business: null, p_owner: null, p_price: tier.id,
      p_kind: kind, p_signup: signup, p_token_hash: tokenHash,
    })) as Checkout
    return c.json(await launchCashfree(db, a, signupCustomer(a, signup)))
  })

  guard("/cashfree/business-signup/status", async (c, body) => {
    const db = adminClient()
    const { pending, signup } = await byToken(c, db, body.token)
    if (pending.subscription_id) return c.json({ status: "consumed" })
    const state = await cashfreeStatus(db, pending)
    return c.json({ ...state, ...(state.status === "paid" ? { ownerName: signup.name, businessName: signup.businessName,
      email: signup.email, phone: signup.phone } : {}) })
  })
  guard("/cashfree/business-signup/resume", async (c, body) => {
    const db = adminClient()
    const { pending, signup } = await byToken(c, db, body.token)
    const state = await cashfreeStatus(db, pending)
    if (state.status !== "pending") return c.json(state)
    return c.json(await launchCashfree(db, pending, signupCustomer(pending, signup)))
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

  guard("/cashfree/subscription/checkout", async (c, body) => {
    const a = await owner(c, body.businessId)
    const enabled = cashfreeOwnerEnabled(a.businessId)
    if (!enabled) unavailable()
    if (!a.subscription?.payment_required || !emailValid(a.customer.email) || !indianPhone(a.customer.phone))
      cashfreeFail(409, "An eligible business with a billing email and Indian mobile number is required.")
    if (!cashfreeKind(body.kind) || !cashfreeUuid.test(text(body.requestId))) cashfreeFail(400, "Choose a payment option.")
    const db = adminClient()
    const tier = await price(body.tierPriceId)
    const attempt = cashfreeChecked(await db.rpc("perklyn_reserve_cashfree_live", {
      p_request: body.requestId, p_business: a.businessId, p_owner: a.user.id, p_price: tier.id,
      p_kind: body.kind, p_signup: null, p_token_hash: null,
    })) as Checkout
    return c.json(await launchCashfree(db, attempt, a.customer, enabled))
  })
  const ownedAttempt = async (c: any, body: any, db: any, cancel = false) => {
    const a = await owner(c, body.businessId)
    const enabled = cashfreeOwnerEnabled(a.businessId)
    if (!a.subscription) return { attempt: null, customer: a.customer, enabled }
    let query = db.from(table).select("*").eq("subscription_id", a.subscription.id).order("created_at", { ascending: false }).limit(1)
    if (cancel) query = query.eq("kind", "subscription")
    else if (cashfreeUuid.test(text(body.attemptId))) query = query.eq("id", body.attemptId)
    else query = query.eq("closed", false)
    return { attempt: cashfreeChecked(await query.maybeSingle()) as Checkout | null, customer: a.customer, enabled }
  }
  guard("/cashfree/subscription/status", async (c, body) => {
    const db = adminClient()
    const { attempt, enabled } = await ownedAttempt(c, body, db)
    return c.json(attempt ? await cashfreeStatus(db, attempt, enabled) : { status: "none" })
  })
  guard("/cashfree/subscription/resume", async (c, body) => {
    const db = adminClient()
    const { attempt, customer, enabled } = await ownedAttempt(c, body, db)
    if (!attempt) return c.json({ status: "none" })
    const state = await cashfreeStatus(db, attempt, enabled)
    return c.json(state.status === "pending" ? await launchCashfree(db, attempt, customer, enabled) : state)
  })
  guard("/cashfree/subscription/cancel", async (c, body) => {
    const db = adminClient()
    const { attempt } = await ownedAttempt(c, body, db, true)
    if (!attempt) return cashfreeFail(404, "Cashfree renewal was not found.")
    if (!attempt.closed) await reconcileCashfree(db, attempt, { cancel: true })
    return c.json({ cancelled: true })
  })
}
