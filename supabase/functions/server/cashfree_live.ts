export const cashfreeProductionProject = "alndspqybhpvejbsnqnk"
const projectUrl = `https://${cashfreeProductionProject}.supabase.co`
const siteUrl = "https://www.perklyn.in/"
const liveApi = "https://api.cashfree.com/pg"
const version = "2026-01-01"
const utf8 = new TextEncoder()

export const cashfreeUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
export const cashfreeKind = (value: unknown): value is "order" | "subscription" => value === "order" || value === "subscription"
type Json = Record<string, any>
export type Checkout = {
  id: string; merchant_id: string; subscription_id: string | null; tier_price_id: string;
  kind: "order" | "subscription"; interval: "monthly" | "annual"; amount_paise: number;
  session_id: string | null; closed: boolean; review_required: boolean; created_at: string;
  signup: { name: string; businessName: string; phone: string; email: string; device: string } | null;
}

export class CashfreeError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
export const cashfreeFail = (status: number, message: string): never => { throw new CashfreeError(status, message) }
export function cashfreeChecked<T>({ data, error }: { data: T; error: any }): T {
  if (error?.code === "23505") cashfreeFail(409, "A checkout or account already exists. Resume it or contact support before paying again.")
  if (error?.code === "P0001") cashfreeFail(409, "Checkout requires review. If you already paid, contact support; do not pay again.")
  if (error) throw error
  return data
}

const credentials = (env: (key: string) => string | undefined) => {
  const client = env("CASHFREE_CLIENT_ID")?.trim()
  const secret = env("CASHFREE_CLIENT_SECRET")?.trim()
  const url = env("SUPABASE_URL")?.replace(/\/$/, "")
  if (url !== projectUrl || env("CASHFREE_ENV") !== "production" || !client || !secret || /^test/i.test(client)) return null
  return { client, secret }
}
const getEnv = (key: string) => Deno.env.get(key)
export const cashfreeEnabled = (env = getEnv) => env("CASHFREE_CHECKOUT_ENABLED") === "true" && Boolean(credentials(env))
export const cashfreeOwnerEnabled = (businessId: number, env = getEnv) => cashfreeEnabled(env) ||
  (Number.isSafeInteger(businessId) && businessId > 0 && env("CASHFREE_CHECKOUT_ENABLED") === "pilot" &&
    (env("CASHFREE_PILOT_BUSINESS_IDS") ?? "").split(",").some((id) => id.trim() === String(businessId)) && Boolean(credentials(env)))
export const cashfreeCheckoutPrice = (price: Json, now = Date.now()) =>
  price.currency === "INR" && price.tax_inclusive === true && !price.retired_at && Date.parse(price.published_at) <= now

export function liveCashfree(env = getEnv, transport = fetch) {
  const config = credentials(env) ?? cashfreeFail(503, "Live Cashfree is not configured.")
  return {
    secret: config.secret,
    async request(path: string, body?: Json, id?: string): Promise<any> {
      const headers = new Headers({
        "x-api-version": version, "x-client-id": config.client, "x-client-secret": config.secret,
        "content-type": "application/json", accept: "application/json",
      })
      if (id) headers.set("x-idempotency-key", id)
      let result: Response
      try {
        result = await transport(`${liveApi}${path}`, { method: body ? "POST" : "GET", headers,
          body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8_000) })
      } catch { return cashfreeFail(503, "Cashfree did not respond. Resume the same checkout before paying again.") }
      if (result.status === 404) return cashfreeFail(404, "Cashfree has not confirmed this reference.")
      if (!result.ok) {
        console.warn("Cashfree live API returned HTTP", result.status)
        return cashfreeFail(503, "Cashfree could not confirm this request. Resume the same checkout or contact support.")
      }
      return await result.json()
    },
  }
}

export async function cashfreeSignature(raw: Uint8Array, stamp: string, signature: string, secret: string, now = Date.now()) {
  if (!/^\d{10}(?:\d{3})?$/.test(stamp) || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return false
  const time = Number(stamp) * (stamp.length === 10 ? 1000 : 1)
  if (time > now + 5 * 60_000 || time < now - 48 * 60 * 60_000) return false
  const prefix = utf8.encode(stamp)
  const input = new Uint8Array(prefix.length + raw.length)
  input.set(prefix)
  input.set(raw, prefix.length)
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(atob(signature), (char) => char.charCodeAt(0)), input)
}

function safeId(value: unknown) {
  const text = typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)) ? String(value) : ""
  return /^[\w.-]{1,128}$/.test(text) && text !== "." && text !== ".." ? text : ""
}
function paise(value: unknown) {
  const text = String(value)
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(text)) return NaN
  const [base, decimal = ""] = text.split(".")
  return Number(base) * 100 + Number(decimal.padEnd(2, "0"))
}
function providerTime(value: unknown) {
  if (typeof value !== "string") return NaN
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T00:00:00+05:30`)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return NaN
  return Date.parse(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}+05:30`)
}
const providerPath = (a: Checkout) => `${a.kind === "order" ? "/orders" : "/subscriptions"}/${a.merchant_id}`
const orderClosed = (value: unknown) => ["EXPIRED", "TERMINATED"].includes(String(value))
const mandateClosed = (value: unknown) => ["CANCELLED", "CUSTOMER_CANCELLED", "COMPLETED", "EXPIRED", "LINK_EXPIRED"].includes(String(value))
const firstCharge = (a: Pick<Checkout, "created_at">) => new Date(Date.parse(a.created_at) + 26 * 3600_000).toISOString()
export function cashfreeVerifiedPayment(a: Pick<Checkout, "kind" | "merchant_id" | "amount_paise">, entity: Json, payment: Json) {
  const order = a.kind === "order"
  if (payment.payment_status !== "SUCCESS" || (!order && payment.payment_type !== "CHARGE")) return null
  const expected = Number(a.amount_paise)
  const paymentId = safeId(payment.cf_payment_id)
  const start = providerTime(order ? payment.payment_completion_time || payment.payment_time : payment.payment_initiated_date)
  const schedule = order ? null : providerTime(payment.payment_schedule_date)
  const matches = order
    ? entity.order_id === a.merchant_id && entity.order_status === "PAID" && entity.order_currency === "INR" &&
      paise(entity.order_amount) === expected && payment.order_id === a.merchant_id &&
      payment.payment_currency === "INR" && payment.is_captured === true
    : entity.subscription_id === a.merchant_id && payment.subscription_id === a.merchant_id &&
      Boolean(safeId(entity.cf_subscription_id)) && safeId(entity.cf_subscription_id) === safeId(payment.cf_subscription_id) &&
      entity.plan_details?.plan_type === "PERIODIC" && entity.plan_details?.plan_currency === "INR" &&
      entity.plan_details?.plan_interval_type === "MONTH" && entity.plan_details?.plan_intervals === 1 &&
      paise(entity.plan_details?.plan_recurring_amount) === expected &&
      (payment.payment_currency == null || payment.payment_currency === "INR")
  if (!matches || !paymentId || paise(payment.payment_amount) !== expected ||
    !Number.isFinite(start) || (schedule !== null && !Number.isFinite(schedule))) cashfreeFail(409, "Cashfree payment needs review.")
  return { id: `${a.kind}:${paymentId}`, amount: expected, start: new Date(start).toISOString(),
    schedule: schedule === null ? null : new Date(schedule).toISOString() }
}

export const checkoutInfo = (a: Checkout, enabled = cashfreeEnabled()) => ({
  attemptId: a.id, reference: a.merchant_id, kind: a.kind,
  sessionId: enabled && !a.closed && !a.review_required ? a.session_id : null,
})

export async function launchCashfree(db: any, a: Checkout, customer: { id: string; name: string; email: string; phone: string }, enabled = cashfreeEnabled()) {
  if (!enabled) cashfreeFail(503, "Online checkout is unavailable right now.")
  if (a.closed || a.review_required || a.session_id) return checkoutInfo(a, enabled)
  const created = Date.parse(a.created_at)
  if (Date.now() > created + 60 * 60_000) cashfreeFail(409, `This checkout needs review. Contact support with ${a.merchant_id} before paying again.`)
  const amount = Number(a.amount_paise) / 100
  const url = new URL(siteUrl)
  url.searchParams.set("cashfree_return", a.signup ? "signup" : "subscription")
  url.searchParams.set("cashfree_ref", a.merchant_id)
  const expiration = new Date(created + 2 * 3600_000).toISOString()
  const api = liveCashfree()
  const entity = a.kind === "order" ? await api.request("/orders", {
    order_id: a.merchant_id, order_amount: amount, order_currency: "INR", order_expiry_time: expiration,
    customer_details: { customer_id: customer.id, customer_name: customer.name, customer_email: customer.email, customer_phone: customer.phone },
    order_meta: { return_url: url.href, notify_url: `${projectUrl}/functions/v1/cashfree-live-webhook` },
  }, a.id) : await api.request("/subscriptions", {
    subscription_id: a.merchant_id,
    customer_details: { customer_name: customer.name, customer_email: customer.email, customer_phone: customer.phone },
    plan_details: { plan_name: "Perklyn monthly", plan_type: "PERIODIC", plan_currency: "INR",
      plan_amount: amount, plan_max_amount: amount, plan_intervals: 1, plan_interval_type: "MONTH" },
    authorization_details: { authorization_amount: 1, authorization_amount_refund: true, payment_methods: ["upi", "card"] },
    subscription_meta: { return_url: url.href, session_id_expiry: expiration },
    subscription_first_charge_time: firstCharge(a),
  }, a.id)
  const session = a.kind === "order" ? entity.payment_session_id : entity.subscription_session_id
  if ((a.kind === "order" ? entity.order_id : entity.subscription_id) !== a.merchant_id || typeof session !== "string" || !session)
    cashfreeFail(503, "Cashfree returned an unexpected checkout. Do not pay again.")
  cashfreeChecked(await db.from("cashfree_live_checkouts").update({ session_id: session }).eq("id", a.id).eq("closed", false))
  return checkoutInfo({ ...a, session_id: session }, enabled)
}

async function apply(db: any, a: Checkout, payment?: ReturnType<typeof cashfreeVerifiedPayment>, close = false, event?: string, review = false) {
  cashfreeChecked(await db.rpc("perklyn_apply_cashfree_live", {
    p_checkout: a.id, p_event: event ?? null, p_payment: payment?.id ?? null, p_amount: payment?.amount ?? null,
    p_start: payment?.start ?? null, p_schedule: payment?.schedule ?? null, p_close: close, p_review: review,
  }))
}

async function reversal(db: any, api: ReturnType<typeof liveCashfree>, a: Checkout, payment: Json) {
  const cfPaymentId = safeId(payment.cf_payment_id)
  let refunds
  if (a.kind === "order") {
    refunds = await api.request(`${providerPath(a)}/refunds`)
  } else {
    const notices = cashfreeChecked(await db.from("cashfree_live_refund_notices").select("refund_id")
      .eq("provider_payment_id", `subscription:${cfPaymentId}`)) as { refund_id: string }[]
    refunds = await Promise.all(notices.map(({ refund_id }) => api.request(`${providerPath(a)}/refunds/${encodeURIComponent(refund_id)}`)))
  }
  if (!Array.isArray(refunds)) cashfreeFail(503, "Cashfree refund history could not be checked.")
  const matchingRefunds = refunds.filter((r: Json) => r.refund_status === "SUCCESS" &&
    safeId(r.cf_payment_id) === cfPaymentId &&
    (a.kind === "order" ? r.order_id === a.merchant_id : safeId(r.payment_id) === safeId(payment.payment_id)))
  return matchingRefunds.reduce((sum: number, r: Json) => sum + (paise(r.refund_amount) || 0), 0) >= Number(a.amount_paise)
}

export async function reconcileCashfree(db: any, a: Checkout, options: { event?: string; paymentId?: string; reversalEvent?: boolean; dispute?: boolean; cancel?: boolean } = {}) {
  const api = liveCashfree()
  const path = providerPath(a)
  const order = a.kind === "order"
  let entity
  try { entity = await api.request(path) }
  catch (error) {
    if (error instanceof CashfreeError && error.status === 404 && !a.session_id && !options.event && !options.cancel) return { a, authorized: false }
    throw error
  }
  if ((order ? entity.order_id : entity.subscription_id) !== a.merchant_id) cashfreeFail(409, "Cashfree returned a different checkout.")
  if (options.cancel && !order && !mandateClosed(entity.subscription_status)) {
    await api.request(`${path}/manage`, { subscription_id: a.merchant_id, action: "CANCEL" })
    entity = await api.request(path)
    if (entity.subscription_id !== a.merchant_id || !mandateClosed(entity.subscription_status))
      cashfreeFail(503, "Cashfree has not confirmed cancellation yet. Check again shortly.")
  }
  const terminal = order ? orderClosed(entity.order_status) : mandateClosed(entity.subscription_status)
  if (order && entity.order_status !== "PAID") {
    if (options.paymentId || options.reversalEvent) cashfreeFail(503, "Cashfree has not confirmed the payment yet.")
    if (terminal || options.event) await apply(db, a, null, terminal, options.event)
  } else {
    const paymentId = options.paymentId && !terminal ? options.paymentId : ""
    const result = await api.request(`${path}/payments${paymentId ? `/${encodeURIComponent(paymentId)}` : ""}`)
    const list: unknown = paymentId ? [result] : result
    if (!Array.isArray(list) || (paymentId && (!list[0] ||
      safeId(order ? list[0].cf_payment_id : list[0].payment_id) !== paymentId)))
      return cashfreeFail(503, "Cashfree has not confirmed this payment reference.")
    const verified = []
    try {
      for (const item of list) {
        const payment = cashfreeVerifiedPayment(a, entity, item)
        if (payment) verified.push({ item, payment })
      }
    } catch (error) {
      if (error instanceof CashfreeError && error.status === 409) await apply(db, a, null, false, options.event, true)
      throw error
    }
    verified.sort((left, right) => left.payment.start.localeCompare(right.payment.start))
    if ((order && verified.length !== 1) || (options.paymentId && !verified.length))
      cashfreeFail(503, "Cashfree has not confirmed the captured payment yet.")
    for (const { item, payment } of verified) {
      // Check for provider-confirmed reversals before granting access, even on a late success replay.
      const refunded = await reversal(db, api, a, item)
      let disputed = false
      if (order && options.dispute && !refunded) {
        const disputes = await api.request(`/payments/${encodeURIComponent(safeId(item.cf_payment_id))}/disputes`)
        const rows = Array.isArray(disputes) ? disputes : disputes.disputes
        if (!Array.isArray(rows)) cashfreeFail(503, "Cashfree dispute history could not be checked.")
        disputed = rows.length > 0
      }
      if (refunded || disputed) { await apply(db, a, null, false, options.event, true); break }
      await apply(db, a, payment)
    }
    if (terminal || options.event) await apply(db, a, null, terminal, options.event)
  }
  const current = cashfreeChecked(await db.from("cashfree_live_checkouts").select("*").eq("id", a.id).single()) as Checkout
  return { a: current, authorized: !order && entity.subscription_status === "ACTIVE" }
}

export async function cashfreeStatus(db: any, checkout: Checkout, enabled = cashfreeEnabled()) {
  const { a, authorized } = await reconcileCashfree(db, checkout)
  const paid = cashfreeChecked(await db.from("cashfree_live_payments").select("period_end")
    .eq("checkout_id", a.id).order("period_end", { ascending: false }).limit(1).maybeSingle()) as { period_end: string } | null
  return { ...checkoutInfo(a, enabled), canResume: enabled && !a.closed && !a.review_required && !authorized,
    status: a.review_required ? "review"
    : paid ? (Date.parse(paid.period_end) > Date.now() ? "paid" : a.subscription_id ? (a.closed ? "failed" : "authorized") : "review") :
    a.closed ? "failed" : authorized ? "authorized" : "pending",
    ...(authorized ? { sessionId: null } : {}),
  }
}

export async function cashfreeLiveWebhook(request: Request, database: () => any) {
  const json = (body: Json, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } })
  if (request.method !== "POST") return json({ error: "Use POST." }, 405)
  try {
    const api = liveCashfree()
    const reader = request.body?.getReader() ?? cashfreeFail(400, "Missing request body.")
    const buffer = new Uint8Array(128_000)
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (size + value.length > buffer.length) { await reader.cancel(); return json({ error: "Payload is too large." }, 413) }
      buffer.set(value, size)
      size += value.length
    }
    const raw = buffer.slice(0, size)
    if (!await cashfreeSignature(raw, request.headers.get("x-webhook-timestamp") ?? "", request.headers.get("x-webhook-signature") ?? "", api.secret))
      return json({ error: "Invalid Cashfree signature." }, 401)
    let body: Json
    try { body = JSON.parse(new TextDecoder().decode(raw)) } catch { return json({ error: "Invalid JSON." }, 400) }
    const type = String(body?.type)
    const isSubscription = ["SUBSCRIPTION_STATUS_CHANGED", "SUBSCRIPTION_AUTH_STATUS", "SUBSCRIPTION_PAYMENT_SUCCESS",
      "SUBSCRIPTION_REFUND_STATUS", "SUBSCRIPTION_PAYMENT_FAILED", "SUBSCRIPTION_PAYMENT_CANCELLED"].includes(type)
    const dispute = /^(DISPUTE|CHARGEBACK)_/.test(type)
    const isOrder = dispute || ["PAYMENT_SUCCESS_WEBHOOK", "REFUND_STATUS_WEBHOOK", "AUTO_REFUND_STATUS_WEBHOOK"].includes(type)
    if (!isOrder && !isSubscription) return json({ ignored: true })
    const data = body.data ?? {}
    const id = isOrder ? data.order?.order_id ?? data.refund?.order_id ?? data.dispute?.order_id ?? data.order_id
      : data.subscription_id ?? data.subscription_details?.subscription_id ?? data.refund?.subscription_id
    const db = database()
    let fallbackId: string | undefined
    if (type === "SUBSCRIPTION_REFUND_STATUS" && data.refund_status === "SUCCESS") {
      const cfId = safeId(data.cf_payment_id)
      const refundId = safeId(data.refund_id)
      if (!cfId || !refundId) return json({ error: "Missing refund reference." }, 400)
      const key = `subscription:${cfId}`
      cashfreeChecked(await db.from("cashfree_live_refund_notices").upsert({ provider_payment_id: key, refund_id: refundId },
        { onConflict: "provider_payment_id,refund_id", ignoreDuplicates: true }))
      const payment = cashfreeChecked(await db.from("cashfree_live_payments").select("checkout_id")
        .eq("provider_payment_id", key).maybeSingle()) as { checkout_id: string } | null
      fallbackId = payment?.checkout_id
    }
    const lookup = db.from("cashfree_live_checkouts").select("*").eq("kind", isOrder ? "order" : "subscription")
    if (typeof id === "string" && /^pkcfl_[a-f0-9]{32}$/.test(id)) lookup.eq("merchant_id", id)
    else if (fallbackId) lookup.eq("id", fallbackId)
    else return json({ ignored: true })
    const a = cashfreeChecked(await lookup.maybeSingle()) as Checkout | null
    if (!a) return json({ ignored: true })
    const event = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), b => b.toString(16).padStart(2, "0")).join("")
    if (cashfreeChecked(await db.from("cashfree_live_webhooks").select("event_key").eq("event_key", event).maybeSingle()))
      return json({ received: true })
    const success = type === "PAYMENT_SUCCESS_WEBHOOK" || type === "SUBSCRIPTION_PAYMENT_SUCCESS"
    const paymentId = success ? safeId(isOrder ? data.payment?.cf_payment_id : data.payment_id) : ""
    if (success && !paymentId) return json({ error: "Missing payment reference." }, 400)
    await reconcileCashfree(db, a, { event, paymentId, reversalEvent: dispute || type.includes("REFUND"), dispute })
    return json({ received: true })
  } catch (error) {
    console.error("Cashfree webhook needs reconciliation", error instanceof CashfreeError ? error.status : (error as Json)?.code ?? "unknown")
    return json({ error: "Cashfree webhook requires retry." }, 503)
  }
}
