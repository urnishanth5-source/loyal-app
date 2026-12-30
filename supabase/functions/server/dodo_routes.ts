import {
  appReturnUrl, checkoutEnabled, dodoMode, dodoRequest, dodoSubscriptions,
  dodoSnapshot, dodoWebhookSecret, providerUrl, validateDodoProduct, verifyDodoWebhook,
} from "./dodo.ts"
import { billingIntervals, matchesCatalogPrice, readPlanSettings, subscriptionCatalog } from "./subscription_catalog.ts"
import { requireSignupOtp, SignupOtpError, signupOtpIdentity } from "./signup_otp.ts"

export const registerDodoRoutes = (app: any, prefix: string, deps: any) => {
  const { adminClient: db, authenticatedUser, authenticatedAdmin, kv, ownerSubscription,
    effectiveSubscriptionAccess, subscriptionResponse, checkRateLimit, deviceIdentifier,
    normalizePhone, requestIdentifier, cleanText, validUuid, hashText, randomToken,
    loadTierPrice, background, sendWelcomeEmail } = deps
  const dodo = dodoSubscriptions(db)
  const report = (c: any, error: any) => c.json({
    error: error instanceof Error ? error.message : "Unable to update the subscription. Try again or contact support.",
  }, 400)
  const priceInput = async (priceId: unknown) => {
    if (!validUuid(priceId)) throw new Error("Select an available subscription plan.")
    return await loadTierPrice(priceId)
  }
  const business = async (c: any, id: unknown) => {
    const user = await authenticatedUser(c)
    if (!user) return { error: c.json({ error: "Unauthorized" }, 401) }
    const businessId = Number(id)
    const merchant = Number.isSafeInteger(businessId) && businessId > 0 ? await kv.get(`business:${businessId}`) : null
    if (merchant?._ownerId !== user.id) return { error: c.json({ error: "Business was not found." }, 404) }
    return { user, merchant, businessId, subscription: await ownerSubscription(user.id, businessId) }
  }
  const statusLimit = async (key: string) => await checkRateLimit("dodo-status", key, 25, 60_000)
  const pendingByToken = async (value: unknown) => {
    if (typeof value !== "string" || value.length < 20 || value.length > 200) return null
    return dodo.checked<any>(await db().from("pending_business_signups").select("*")
      .eq("token_hash", await hashText(value)).is("razorpay_subscription_id", null).maybeSingle())
  }

  app.post(`${prefix}/business-signup/preflight`, async (c: any) => {
    if (deps.legacyCheckout === false) return c.json({ error: "This checkout has been retired." }, 410)
    try {
      const body = await c.req.json()
      const name = cleanText(body.name, 120)
      const businessName = cleanText(body.businessName, 160)
      const phone = normalizePhone(String(body.phone ?? ""))
      const email = String(body.email ?? "").trim().toLowerCase()
      const device = deviceIdentifier(c)
      if (!name || !businessName || phone.length < 10 || phone.length > 15 || email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !device)
        return c.json({ error: "Complete all business signup details." }, 400)
      if (!checkoutEnabled()) return c.json({ error: "Paid checkout is not available right now." }, 503)
      if (!(await checkRateLimit("paid-signup-ip", requestIdentifier(c), 15, 3600_000)) ||
        !(await checkRateLimit("paid-signup-phone", phone, 5, 3600_000)))
        return c.json({ error: "Too many signup attempts. Try again later." }, 429)
      if (await kv.get(`login:business:${phone}`))
        return c.json({ error: "A business account already exists for this phone number." }, 409)
      const deviceAccounts = await kv.get(`signup-device:${await hashText(device)}`)
      if (deviceAccounts?.accountIds?.length >= 5)
        return c.json({ error: "This device has reached its account limit." }, 429)
      if (body.freeSignup === true) return c.json({ error: "Choose Base, Pro, or Max to sign up." }, 400)
      const price = await priceInput(body.tierPriceId)
      const token = randomToken()
      const pending: any = dodo.checked(await db().from("pending_business_signups").insert({
        token_hash: await hashText(token), owner_name: name, business_name: businessName, phone, email,
        tier_price_id: price.id, expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      }).select("id").single())
      const checkout = await dodo.start({
        priceId: price.id, interval: price.interval, cents: Number(price.amount_paise), currency: price.currency,
        target: `signup:${await hashText(phone)}`, signupId: pending.id, email, name,
      })
      return c.json({ ...checkout, token })
    } catch (error) { return report(c, error) }
  })

  app.post(`${prefix}/business-signup/status`, async (c: any) => {
    try {
      if (!(await statusLimit(requestIdentifier(c)))) return c.json({ error: "Try again shortly." }, 429)
      const pending = await pendingByToken((await c.req.json()).token)
      if (!pending) return c.json({ error: "Pending signup was not found." }, 404)
      const attempt = await dodo.attemptBy("signup_id", pending.id)
      const state = pending.consumed_user_id ? "consumed" : await dodo.reconcile(attempt)
      return c.json({
        status: state ?? "failed",
        ...(deps.legacyCheckout !== false && ["pending", "retry_payment"].includes(state) && attempt?.checkout_url ? { checkoutUrl: providerUrl(attempt.checkout_url) } : {}),
        ...(state === "paid" ? { ownerName: pending.owner_name, businessName: pending.business_name,
          email: pending.email, phone: pending.phone } : {}),
      })
    } catch (error) { return report(c, error) }
  })

  app.post(`${prefix}/business-signup/complete`, async (c: any) => {
    try {
      if (!(await checkRateLimit("dodo-complete", requestIdentifier(c), 10, 60_000)))
        return c.json({ error: "Try again shortly." }, 429)
      const { token, password, emailChallengeId, emailCode } = await c.req.json()
      const pending = await pendingByToken(token)
      if (!pending) return c.json({ error: "Pending signup was not found." }, 404)
      if (pending.consumed_user_id) return c.json({ completed: true })
      if (typeof password !== "string" || password.length < 10 || password.length > 128)
        return c.json({ error: "Password must contain between 10 and 128 characters." }, 400)
      const device = deviceIdentifier(c)
      if (!device) return c.json({ error: "This device could not be verified." }, 400)
      const attempt = await dodo.attemptBy("signup_id", pending.id)
      if (attempt?.status !== "paid" || !attempt.payment_id)
        return c.json({ error: "Dodo has not confirmed this subscription payment yet." }, 409)
      const subscription = attempt.free_signup ? null : await dodoRequest(`/subscriptions/${encodeURIComponent(attempt.provider_subscription_id)}`)
      const snapshot = subscription ? dodoSnapshot(subscription) : null
      if (!attempt.free_signup && (subscription?.subscription_id !== attempt.provider_subscription_id || subscription?.product_id !== attempt.product_id ||
          subscription.status !== "active" || subscription.cancel_at_next_billing_date ||
          !snapshot?.p_end || Date.parse(snapshot.p_end) <= Date.now() || !subscription.customer?.customer_id))
        return c.json({ error: "Your payment needs review. Contact support with your Dodo receipt; do not pay again." }, 409)
      if (await kv.get(`login:business:${pending.phone}`))
        return c.json({ error: "This phone is already registered. Contact support with your Dodo receipt." }, 409)
      const identity = async () => dodo.checked<string | null>(await db().rpc("perklyn_dodo_signup_identity", { p_signup: pending.id }))
      let userId = await identity()
      if (!userId) {
        await requireSignupOtp(db(), signupOtpIdentity("business", pending.phone, pending.email, device), emailChallengeId, emailCode)
        const { data } = await db().auth.admin.createUser({
          email: pending.email, password, email_confirm: true,
          app_metadata: { perklyn_dodo_signup: pending.id },
          user_metadata: { role: "business", name: pending.owner_name, phone: pending.phone,
            businessName: pending.business_name, signupMethod: "dodo" },
        })
        userId = data?.user?.id ?? await identity()
      }
      if (!userId) return c.json({ error: "We couldn't finish account setup. Contact support with your Dodo receipt." }, 409)
      dodo.checked(await db().rpc("perklyn_complete_dodo_signup", {
        p_signup: pending.id, p_user: userId, p_device_key: `signup-device:${await hashText(device)}`,
        p_customer: subscription?.customer?.customer_id ?? null, p_start: snapshot?.p_start ?? null, p_end: snapshot?.p_end ?? null,
      }))
      background(sendWelcomeEmail({ userId, name: pending.owner_name, email: pending.email, role: "business" }))
      return c.json({ completed: true }, 201)
    } catch (error) {
      if (error instanceof SignupOtpError) return c.json({ error: error.message }, error.status)
      return report(c, error)
    }
  })

  app.post(`${prefix}/payments/dodo/webhook`, async (c: any) => {
    const secret = dodoWebhookSecret()
    if (!secret) return c.json({ error: "Webhook not configured." }, 503)
    let verified
    try { verified = verifyDodoWebhook(await c.req.text(), c.req.raw.headers, secret) }
    catch { return c.json({ error: "Invalid webhook signature." }, 401) }
    try {
      await dodo.webhook(verified.id, verified.event)
      return c.json({ received: true })
    } catch {
      console.error("Dodo webhook requires retry", { eventId: verified.id })
      return c.json({ error: "Webhook processing failed." }, 503)
    }
  })

  app.post(`${prefix}/subscription/checkout`, async (c: any) => {
    if (deps.legacyCheckout === false) return c.json({ error: "This checkout has been retired." }, 410)
    try {
      const body = await c.req.json()
      const owned = await business(c, body.businessId)
      if (owned.error) return owned.error
      const { subscription, user, merchant } = owned
      if (!subscription?.payment_required || subscription.cashfree_sandbox ||
        ["active", "authenticated", "cancel_at_period_end"].includes(subscription.status) ||
        (subscription.dodo_subscription_id && !["cancelled", "completed"].includes(subscription.status)))
        return c.json({ error: "This business already has a subscription or does not require one." }, 409)
      if (!(await checkRateLimit("dodo-existing-checkout", user.id, 10, 60_000)))
        return c.json({ error: "Try again shortly." }, 429)
      const price = await priceInput(body.tierPriceId)
      const profile = await kv.get(`profile:${user.id}`)
      const email = profile?.email ?? user.email
      if (!email) return c.json({ error: "A billing email is required. Contact support." }, 409)
      return c.json(await dodo.start({
        priceId: price.id, interval: price.interval, cents: Number(price.amount_paise), currency: price.currency,
        target: `business:${subscription.id}`, subscriptionId: subscription.id,
        name: profile?.name || merchant.name, email,
      }))
    } catch (error) { return report(c, error) }
  })

  app.post(`${prefix}/subscription/checkout/confirm`, async (c: any) => {
    try {
      const body = await c.req.json()
      const owned = await business(c, body.businessId)
      if (owned.error) return owned.error
      if (!validUuid(body.attemptId)) return c.json({ error: "Checkout was not found." }, 404)
      if (!(await statusLimit(owned.user.id))) return c.json({ error: "Try again shortly." }, 429)
      const attempt = await dodo.attemptBy("id", body.attemptId)
      if (!attempt?.business_subscription_id || attempt.business_subscription_id !== owned.subscription?.id)
        return c.json({ error: "Checkout was not found." }, 404)
      const status = await dodo.reconcile(attempt)
      return c.json({
        status,
        ...(deps.legacyCheckout !== false && ["pending", "retry_payment"].includes(status) && attempt.checkout_url ? { checkoutUrl: providerUrl(attempt.checkout_url) } : {}),
        subscription: subscriptionResponse(await effectiveSubscriptionAccess(owned.businessId)),
      })
    } catch (error) { return report(c, error) }
  })

  app.put(`${prefix}/subscription/change`, async (c: any) => {
    if (deps.legacyCheckout === false) return c.json({ error: "Contact Perklyn support for legacy billing." }, 410)
    try {
      const body = await c.req.json()
      const owned = await business(c, body.businessId)
      if (owned.error) return owned.error
      const s = owned.subscription
      if (!s?.dodo_subscription_id || s.dodo_mode !== dodoMode() || s.status !== "active")
        return c.json({ error: "There is no active Dodo subscription to change." }, 409)
      const price = await priceInput(body.tierPriceId)
      if (s.tier_price_id === price.id) return c.json({ error: "Choose a different plan." }, 400)
      if (s.subscription_tier_prices?.currency !== price.currency)
        return c.json({ error: "Your existing subscription keeps its original currency. Contact support to move to an INR plan." }, 409)
      const product = await dodo.mapProduct(price.id)
      validateDodoProduct(await dodoRequest(`/products/${encodeURIComponent(product)}`), product, price.interval, Number(price.amount_paise), price.currency)
      await dodoRequest(`/subscriptions/${encodeURIComponent(s.dodo_subscription_id)}/change-plan`, "POST", {
        product_id: product, quantity: 1, effective_at: "next_billing_date",
        proration_billing_mode: "full_immediately", on_payment_failure: "prevent_change", cancel_scheduled_change_plan: true,
      })
      dodo.checked(await db().from("business_subscriptions").update({
        pending_tier_price_id: price.id, change_scheduled_at: s.current_period_end,
      }).eq("id", s.id).eq("tier_price_id", s.tier_price_id).eq("status", "active"))
      return c.json({ scheduled: true })
    } catch (error) { return report(c, error) }
  })

  app.post(`${prefix}/subscription/cancel`, async (c: any) => {
    try {
      const body = await c.req.json()
      const owned = await business(c, body.businessId)
      if (owned.error) return owned.error
      const s = owned.subscription
      if (!s?.dodo_subscription_id || s.dodo_mode !== dodoMode() || s.status !== "active")
        return c.json({ error: "There is no active Dodo subscription to cancel." }, 409)
      const path = `/subscriptions/${encodeURIComponent(s.dodo_subscription_id)}`
      await dodoRequest(path, "PATCH", { cancel_at_next_billing_date: true })
      const checkedAt = new Date().toISOString()
      const current = await dodoRequest(path)
      if (current.cancel_at_next_billing_date !== true) throw new Error("Dodo has not confirmed the cancellation. Check again shortly.")
      await dodo.apply(current, checkedAt)
      return c.json({ cancelledAtPeriodEnd: true })
    } catch (error) { return report(c, error) }
  })

  app.post(`${prefix}/subscription/portal`, async (c: any) => {
    if (deps.legacyCheckout === false) return c.json({ error: "Contact Perklyn support for legacy billing." }, 410)
    try {
      const owned = await business(c, (await c.req.json()).businessId)
      if (owned.error) return owned.error
      const s = owned.subscription
      if (!s?.dodo_customer_id || s.dodo_mode !== dodoMode())
        return c.json({ error: "No Dodo billing account was found." }, 404)
      if (!(await statusLimit(owned.user.id))) return c.json({ error: "Try again shortly." }, 429)
      const params = new URLSearchParams({ return_url: appReturnUrl("subscription") })
      const session = await dodoRequest(`/customers/${encodeURIComponent(s.dodo_customer_id)}/customer-portal/session?${params}`, "POST")
      return c.json({ url: providerUrl(session.link) })
    } catch (error) { return report(c, error) }
  })

  app.get(`${prefix}/admin/dodo-status`, async (c: any) => {
    if (!(await authenticatedAdmin(c))) return c.json({ error: "Admin session expired." }, 401)
    try {
      const mode = dodoMode()
      const mappings: any[] = dodo.checked(await db().from("dodo_subscription_products").select("tier_price_id").eq("mode", mode))
      const prices: any[] = dodo.checked(await db().from("subscription_tier_prices")
        .select("id,interval,currency,amount_paise,subscription_tiers!inner(*)").is("retired_at", null)
        .eq("subscription_tiers.published", true).is("subscription_tiers.archived_at", null))
      const mappedCount = prices.filter((price) => {
        const plan = readPlanSettings(price.subscription_tiers)
        return plan && matchesCatalogPrice(plan, price.interval, price.currency, price.amount_paise) &&
          mappings.some((mapping) => mapping.tier_price_id === price.id)
      }).length
      const failedEvents = dodo.checked(await db().from("dodo_webhook_inbox").select("event_id,event_type,received_at")
        .eq("mode", mode).eq("status", "failed").order("received_at", { ascending: false }).limit(10))
      const unfinished = dodo.checked(await db().from("dodo_checkout_attempts").select("id,provider_subscription_id,checked_at")
        .eq("mode", mode).eq("status", "paid").not("signup_id", "is", null).order("checked_at", { ascending: false }).limit(10))
      const unresolved = dodo.checked(await db().from("dodo_checkout_attempts").select("id,created_at")
        .eq("mode", mode).eq("status", "creating").lt("created_at", new Date(Date.now() - 60_000).toISOString())
        .order("created_at", { ascending: false }).limit(10))
      let connectivityError = ""
      try { await dodoRequest("/products?page_size=1") }
      catch (error) { connectivityError = error instanceof Error ? error.message : "Unable to reach Dodo." }
      return c.json({ connected: !connectivityError, error: connectivityError, mode, webhookConfigured: Boolean(dodoWebhookSecret()),
        checkoutEnabled: deps.legacyCheckout !== false && checkoutEnabled(), mappedCount,
        unmappedCount: subscriptionCatalog.length * billingIntervals.length - mappedCount,
        failedEvents, unfinished, unresolved })
    } catch (error) { return report(c, error) }
  })

  app.post(`${prefix}/admin/dodo-products/sync`, async (c: any) => {
    if (!(await authenticatedAdmin(c))) return c.json({ error: "Admin session expired." }, 401)
    if (deps.legacyCheckout === false) return c.json({ error: "Legacy billing can no longer publish plans." }, 410)
    try {
      if (!(await checkRateLimit("dodo-product-sync", requestIdentifier(c), 5, 60_000)))
        return c.json({ error: "Try again shortly." }, 429)
      const items: any[] = []
      for (let page = 0; page < 8; page += 1) {
        const result = await dodoRequest(`/products?archived=false&recurring=true&page_size=50&page_number=${page}`)
        if (!Array.isArray(result.items)) throw new Error("Dodo did not return a product catalog.")
        items.push(...result.items)
        if (result.items.length < 50) break
        if (page === 7) throw new Error("The Dodo catalog is too large to verify safely.")
      }
      const tiers: any[] = dodo.checked(await db().from("subscription_tiers").select("*")
        .in("slug", subscriptionCatalog.map((plan) => plan.slug)))
      if (tiers.length !== subscriptionCatalog.length || tiers.some((tier) => !readPlanSettings(tier)))
        throw new Error("Apply the INR plan migration before linking Dodo products.")
      const catalog = await Promise.all(tiers.map(async (tier) => ({
        id: tier.id,
        products: await Promise.all(billingIntervals.map(async (interval) => {
          const plan = readPlanSettings(tier)!
          const matches = items.filter((item) => item.metadata?.perklyn_plan === plan.slug &&
            item.metadata?.perklyn_interval === interval)
          const product = matches[0]?.product_id
          if (matches.length !== 1 || typeof product !== "string")
            throw new Error(`Tag exactly one Dodo product for ${plan.name} / ${interval}.`)
          const info = await dodoRequest(`/products/${encodeURIComponent(product)}`)
          const tax_inclusive = validateDodoProduct(info, product, interval, plan[interval], "INR")
          return { interval, cents: plan[interval], product, tax_inclusive }
        })),
      })))
      dodo.checked(await db().rpc("perklyn_publish_inr_catalog", { p_mode: dodoMode(), p_tiers: catalog }))
      return c.json({ linked: catalog.length * billingIntervals.length })
    } catch (error) { return report(c, error) }
  })
}
