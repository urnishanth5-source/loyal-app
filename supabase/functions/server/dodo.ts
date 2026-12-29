import { Webhook } from "npm:standardwebhooks@1.0.0"
import { isStagingSupabaseUrl } from "./staging_target.ts"

export const dodoMode = () => {
  const mode = Deno.env.get("DODO_PAYMENTS_MODE")?.trim() || "test"
  if (mode !== "test" && mode !== "live") throw new Error("Invalid Dodo mode.")
  return mode
}

const dodoSecret = (name: string) =>
  isStagingSupabaseUrl(Deno.env.get("SUPABASE_URL")) ? "" : (Deno.env.get(name) ?? "").trim()
const apiKey = () => dodoSecret("DODO_API_KEY")
export const dodoWebhookSecret = () => dodoSecret("DODO_PAYMENTS_WEBHOOK_SECRET")
export const freeDodoProduct = () => Deno.env.get("DODO_FREE_PRODUCT_ID")?.trim() ||
  (dodoMode() === "live" ? "pdt_0NuFwrnIrhVTFfaqJBtOO" : "")
export const checkoutEnabled = () => {
  if (Deno.env.get("DODO_CHECKOUT_ENABLED") !== "true" || !apiKey() || !dodoWebhookSecret()) return false
  if (dodoMode() === "live") return true
  const appOrigin = Deno.env.get("DODO_APP_ORIGIN")
  const databaseOrigin = Deno.env.get("SUPABASE_URL")
  return Boolean(appOrigin && databaseOrigin &&
    !["perklyn.in", "www.perklyn.in"].includes(new URL(appOrigin).hostname) &&
    new URL(databaseOrigin).hostname !== "alndspqybhpvejbsnqnk.supabase.co")
}

export const appReturnUrl = (flow: "signup" | "subscription") => {
  const url = new URL(Deno.env.get("DODO_APP_ORIGIN") || "https://www.perklyn.in")
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Configure a valid HTTPS Dodo return origin.")
  return `${url.origin}/?dodo_return=${flow}`
}

export const providerUrl = (value: string) => {
  const url = new URL(value)
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
    !["checkout.dodopayments.com", "test.checkout.dodopayments.com",
      "customer.dodopayments.com", "test.customer.dodopayments.com"].includes(url.hostname))
    throw new Error("Dodo returned an unexpected payment link.")
  return url.href
}

export class DodoError extends Error {
  constructor(public status: number) {
    super(`Dodo Payments request failed (HTTP ${status}).`)
  }
}

export const dodoRequest = async (path: string, method = "GET", body?: unknown) => {
  const key = apiKey()
  if (!key) throw new Error("Dodo API credentials are not configured.")
  const response = await fetch(`https://${dodoMode()}.dodopayments.com${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) throw new DodoError(response.status)
  const text = await response.text()
  return text ? JSON.parse(text) : {}
}

export const verifyDodoWebhook = (body: string, headers: Headers, secret: string) => {
  const id = headers.get("webhook-id")
  const timestamp = headers.get("webhook-timestamp")
  const signature = headers.get("webhook-signature")
  if (!id || id.length > 200 || !timestamp || !signature) throw new Error("Missing webhook headers.")
  const event = new Webhook(secret).verify(body, {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  }) as any
  return { id, event }
}

export const validateDodoProduct = (product: any, id: string, interval: string, cents: number, currency = "USD") => {
  const price = product?.price
  if (product?.product_id !== id || !product.is_recurring || product.archived || product.archived_at ||
    price?.type !== "recurring_price" || price.currency !== currency || price.price !== cents ||
    Number(price.trial_period_days ?? 0) !== 0 || Number(price.discount_bps ?? price.discount ?? 0) !== 0 ||
    price.payment_frequency_count !== 1 ||
    String(price.payment_frequency_interval).toLowerCase() !== (interval === "monthly" ? "month" : "year"))
    throw new Error(`The ${interval} Dodo product must match the ${currency} price and billing interval, with no trial or discount.`)
  return Boolean(price.tax_inclusive)
}

const date = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null

export const dodoSnapshot = (subscription: any, event?: any) => {
  const cancel = subscription.cancel_at_next_billing_date === true
  const end = date(subscription.next_billing_date)
  const statuses: Record<string, string> = {
    active: cancel ? "cancel_at_period_end" : "active", past_due: "past_due", on_hold: "halted",
    paused: "halted", failed: "cancelled", cancelled: "cancelled", expired: "completed",
  }
  const status = statuses[subscription.status] ?? "pending"
  return {
    p_status: status,
    p_start: date(subscription.previous_billing_date),
    p_end: end,
    p_grace: status === "past_due" ? date(subscription.past_due_ends_at ?? (
      event?.type === "subscription.past_due" ? event.data?.past_due_ends_at : undefined)) : null,
    p_cancel: cancel,
  }
}

export const isInitialDodoPayment = (attempt: any, payment: any, subscription: any, cents: number, currency = "USD") =>
  typeof attempt.session_id === "string" && payment.checkout_session_id === attempt.session_id &&
  payment.metadata?.perklyn_attempt_id === attempt.id &&
  payment.status === "succeeded" && payment.currency === currency && payment.total_amount >= cents &&
  (payment.charge_type == null || payment.charge_type === "new") &&
  (payment.subscription_id === subscription.subscription_id ||
    (payment.subscription_ids?.length === 1 && payment.subscription_ids[0] === subscription.subscription_id)) &&
  payment.customer?.customer_id === subscription.customer?.customer_id &&
  Boolean(subscription.customer?.customer_id) && subscription.product_id === attempt.product_id &&
  subscription.recurring_pre_tax_amount === cents && subscription.currency === currency &&
  subscription.status === "active" && Date.parse(subscription.next_billing_date) > Date.now()

export const paidDodoPeriod = (payment: any, subscriptionId: string, periodEnd: string, currency = "USD") =>
  payment?.status === "succeeded" && payment.currency === currency &&
  payment.is_update_payment_method !== true && Number(payment.total_amount) > 0 &&
  (payment.service_periods ?? []).some((period: any) => period.subscription_id === subscriptionId &&
    Date.parse(period.ends_at) >= Date.parse(periodEnd))

export const isFreeDodoPayment = (attempt: any, payment: any) =>
  Boolean(attempt.free_signup && attempt.signup_id && attempt.session_id &&
    payment.checkout_session_id === attempt.session_id &&
    payment.metadata?.perklyn_attempt_id === attempt.id &&
    payment.status === "succeeded" && payment.currency === "USD" && payment.total_amount === 0 &&
    !payment.subscription_id && !payment.subscription_ids?.length &&
    payment.product_cart?.length === 1 && payment.product_cart[0]?.product_id === attempt.product_id &&
    payment.product_cart[0]?.quantity === 1)

export const dodoSubscriptions = (db: () => any) => {
  const checked = <T>(result: { data: T; error: any }): T => {
    if (result.error) {
      console.error("Dodo persistence error", result.error.code)
      throw new Error("Unable to update subscription records. Try again or contact support.")
    }
    return result.data
  }
  const mapProduct = async (priceId: string) => {
    const row: any = checked(await db().from("dodo_subscription_products")
      .select("product_id").eq("mode", dodoMode()).eq("tier_price_id", priceId).maybeSingle())
    if (!row) throw new Error("This plan is not available for Dodo checkout.")
    return row.product_id as string
  }
  const attemptBy = async (column: string, id: string) =>
    checked<any>(await db().from("dodo_checkout_attempts").select("*").eq("mode", dodoMode()).eq(column, id).maybeSingle())

  const start = async (input: {
    priceId: string | null; interval?: string; cents: number; currency: string; target: string;
    signupId?: string; subscriptionId?: string; name: string; email: string
  }) => {
    if (!checkoutEnabled()) throw new Error("Paid checkout is not available right now.")
    const returnUrl = appReturnUrl(input.signupId ? "signup" : "subscription")
    let existing: any = checked(await db().from("dodo_checkout_attempts").select("*")
      .eq("mode", dodoMode()).eq("target_key", input.target).in("status", ["creating", "pending", "paid"]).maybeSingle())
    if (existing?.status === "pending") {
      const state = await reconcile(existing)
      if (state === "failed") existing = null
      else if (state !== "retry_payment") existing.status = state
    }
    if (existing) {
      if ((!input.signupId || input.signupId === existing.signup_id) && existing.tier_price_id === input.priceId &&
        existing.status === "pending" && existing.checkout_url)
        return { checkoutUrl: providerUrl(existing.checkout_url), attemptId: existing.id }
      throw new Error("A checkout is already in progress. Resume it in the original tab or contact support.")
    }
    const free = input.priceId === null
    if (free && (!input.signupId || input.subscriptionId)) throw new Error("Free checkout is for new signup only.")
    const productId = free ? freeDodoProduct() : await mapProduct(input.priceId!)
    if (!productId) throw new Error("Free checkout is not configured in this environment.")
    const product = await dodoRequest(`/products/${encodeURIComponent(productId)}`)
    if (free) {
      if (product?.product_id !== productId || product.is_recurring !== false || product.archived || product.archived_at ||
        product.price?.type !== "one_time_price" || product.price?.currency !== "USD" || product.price?.price !== 0 ||
        product.price?.pay_what_you_want)
        throw new Error("The free signup product must be a one-time $0 USD product.")
    } else validateDodoProduct(product, productId, input.interval!, input.cents, input.currency)
    const attempt: any = checked(await db().from("dodo_checkout_attempts").insert({
      mode: dodoMode(), target_key: input.target, tier_price_id: input.priceId, product_id: productId,
      signup_id: input.signupId ?? null, business_subscription_id: input.subscriptionId ?? null,
      ...(free ? { free_signup: true } : {}),
    }).select().single())
    try {
      const session = await dodoRequest("/checkouts", "POST", {
        product_cart: [{ product_id: productId, quantity: 1 }],
        customer: { email: input.email, name: input.name },
        metadata: { perklyn_attempt_id: attempt.id },
        return_url: returnUrl, cancel_url: returnUrl,
        feature_flags: { allow_discount_code: false, allow_currency_selection: false },
        ...(!free ? { billing_currency: input.currency, subscription_data: { trial_period_days: 0 } } : {}),
      })
      const checkoutUrl = providerUrl(session.checkout_url)
      if (!session.session_id) throw new Error("Dodo checkout did not return a session.")
      checked(await db().from("dodo_checkout_attempts").update({
        session_id: session.session_id, checkout_url: checkoutUrl, status: "pending",
      }).eq("id", attempt.id))
      return { checkoutUrl, attemptId: attempt.id }
    } catch (error) {
      if (error instanceof DodoError && [400, 401, 403, 404, 422].includes(error.status))
        checked(await db().from("dodo_checkout_attempts").update({ status: "failed" }).eq("id", attempt.id))
      throw error
    }
  }

  const apply = async (subscription: any, checkedAt: string, eventId?: string, event?: any, attempt?: any, paymentId?: string) => {
    const id = subscription.subscription_id
    const snapshot = dodoSnapshot(subscription, event)
    if (["active", "cancel_at_period_end"].includes(snapshot.p_status) && !attempt) {
      const current: any = checked(await db().from("business_subscriptions").select("current_period_end")
        .eq("dodo_mode", dodoMode()).eq("dodo_subscription_id", id).maybeSingle())
      if (!snapshot.p_end) throw new Error("Dodo did not return a valid paid-through date.")
      if (current && (!current.current_period_end || Date.parse(snapshot.p_end) > Date.parse(current.current_period_end))) {
        const mapping: any = checked(await db().from("dodo_subscription_products")
          .select("subscription_tier_prices!inner(currency)").eq("mode", dodoMode())
          .eq("product_id", subscription.product_id).single())
        const currency = mapping.subscription_tier_prices.currency
        if (subscription.currency !== currency) throw new Error("Dodo renewal currency does not match the subscription price.")
        const query = new URLSearchParams({ subscription_id: id, status: "succeeded", page_size: "20" })
        const payments = await dodoRequest(`/payments?${query}`)
        if (!(payments.items ?? []).some((payment: any) => paidDodoPeriod(payment, id, snapshot.p_end!, currency))) {
          throw new Error("Dodo has not confirmed payment for the next service period.")
        }
      }
    }
    checked(await db().rpc("perklyn_apply_dodo_snapshot", {
      p_mode: dodoMode(), p_event: eventId ?? null, p_attempt: attempt?.id ?? null,
      p_subscription: subscription.subscription_id, p_payment: paymentId ?? null,
      p_customer: subscription.customer?.customer_id ?? null, p_product: subscription.product_id,
      ...snapshot, p_checked: checkedAt,
    }))
  }

  const reconcile = async (attempt: any, eventId?: string, event?: any) => {
    if (!attempt || !attempt.session_id || !["pending", "paid", "consumed"].includes(attempt.status)) return attempt?.status
    const checkedAt = new Date().toISOString()
    if (attempt.status !== "pending" && !eventId) return attempt.status
    const session = await dodoRequest(`/checkouts/${encodeURIComponent(attempt.session_id)}`)
    if (session.id !== attempt.session_id) throw new Error("Checkout session mismatch.")
    const expired = Date.now() - Date.parse(session.created_at) >= 25 * 3600_000
    const paymentNeedsRetry = ["failed", "cancelled", "requires_payment_method"].includes(session.payment_status)
    const unpaid = !session.payment_id || paymentNeedsRetry
    if (attempt.status === "pending" && expired && unpaid) {
      checked(await db().from("dodo_checkout_attempts").update({ status: "failed" }).eq("id", attempt.id).eq("status", "pending"))
      return "failed"
    }
    if (attempt.status === "pending" && paymentNeedsRetry) return "retry_payment"
    if (session.payment_status !== "succeeded" || !session.payment_id) return attempt.status
    const payment = await dodoRequest(`/payments/${encodeURIComponent(session.payment_id)}`)
    if (payment.payment_id !== session.payment_id) throw new Error("Payment ID mismatch.")
    if (attempt.free_signup) {
      if (!isFreeDodoPayment(attempt, payment)) throw new Error("The free payment does not match this signup.")
      return checked<string>(await db().rpc("perklyn_confirm_dodo_free_signup", {
        p_mode: dodoMode(), p_event: eventId ?? null, p_attempt: attempt.id,
        p_payment: payment.payment_id,
      }))
    }
    const id = payment.subscription_id ?? (payment.subscription_ids?.length === 1 ? payment.subscription_ids[0] : null)
    if (!id || payment.payment_id !== session.payment_id) return attempt.status
    const subscription = await dodoRequest(`/subscriptions/${encodeURIComponent(id)}`)
    if (subscription.subscription_id !== id) throw new Error("Subscription ID mismatch.")
    if (attempt.status === "pending") {
      const price: any = checked(await db().from("subscription_tier_prices")
        .select("amount_paise,currency").eq("id", attempt.tier_price_id).single())
      if (!isInitialDodoPayment(attempt, payment, subscription, Number(price.amount_paise), price.currency)) return "pending"
    }
    await apply(subscription, checkedAt, eventId, event, attempt, payment.payment_id)
    return attempt.signup_id ? "paid" : "consumed"
  }

  const webhook = async (id: string, event: any) => {
    const type = String(event?.type ?? "")
    if (!["payment.succeeded", "payment.failed", "subscription.active", "subscription.updated", "subscription.renewed",
      "subscription.past_due", "subscription.on_hold", "subscription.failed", "subscription.plan_changed",
      "subscription.cancelled", "subscription.expired", "subscription.paused", "subscription.unpaused"].includes(type)) return
    const data = event.data ?? {}
    const subId = data.subscription_id ?? (data.subscription_ids?.length === 1 ? data.subscription_ids[0] : null)
    const paymentId = data.payment_id ?? null
    const key = { mode: dodoMode(), event_id: id }
    const scope = (q: any) => q.eq("mode", key.mode).eq("event_id", key.event_id)
    checked(await db().from("dodo_webhook_inbox").upsert({
      ...key, event_type: type, provider_subscription_id: subId, payment_id: paymentId,
    }, { onConflict: "mode,event_id", ignoreDuplicates: true }))
    const row: any = checked(await scope(db().from("dodo_webhook_inbox").select("status")).single())
    if (row.status === "processed") return
    try {
      const checkedAt = new Date().toISOString()
      const existing: any = subId ? checked(await db().from("business_subscriptions").select("id")
        .eq("dodo_mode", key.mode).eq("dodo_subscription_id", subId).maybeSingle()) : null
      if (existing) {
        const subscription = await dodoRequest(`/subscriptions/${encodeURIComponent(subId)}`)
        if (subscription.subscription_id !== subId) throw new Error("Subscription ID mismatch.")
        await apply(subscription, checkedAt, id, event)
        return
      }
      let attemptId = data.metadata?.perklyn_attempt_id
      if (!attemptId && !subId && paymentId) {
        const payment = await dodoRequest(`/payments/${encodeURIComponent(paymentId)}`)
        attemptId = payment.metadata?.perklyn_attempt_id
      }
      if (!attemptId && subId) {
        const subscription = await dodoRequest(`/subscriptions/${encodeURIComponent(subId)}`)
        attemptId = subscription.metadata?.perklyn_attempt_id
      }
      const attempt = typeof attemptId === "string" && /^[a-f0-9-]{36}$/i.test(attemptId)
        ? await attemptBy("id", attemptId) : null
      if (attempt) {
        const status = await reconcile(attempt, id, event)
        if (status === "pending" || status === "creating" || status === "retry_payment") {
          if (!["payment.failed", "subscription.failed"].includes(type))
            throw new Error("Checkout is not yet available for reconciliation.")
        }
      } else if (attemptId) {
        throw new Error("Checkout record was not found.")
      }
      checked(await scope(db().from("dodo_webhook_inbox").update({ status: "processed", processed_at: new Date().toISOString() })))
    } catch (error) {
      await scope(db().from("dodo_webhook_inbox").update({ status: "failed" })).neq("status", "processed")
      throw error
    }
  }

  return { checked, mapProduct, attemptBy, start, reconcile, webhook, apply }
}
