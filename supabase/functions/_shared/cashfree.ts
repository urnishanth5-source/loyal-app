import { createClient } from "jsr:@supabase/supabase-js@2.49.8"
import { isStagingSupabaseUrl, STAGING_SITE_ORIGIN, STAGING_SUPABASE_URL } from "../server/staging_target.ts"

type Action = "order" | "subscription" | "verify" | "webhook"
type Checkout = {
  id: string; subscription_id: string; merchant_id: string; tier_price_id: string
  kind: "order" | "subscription"; interval: "monthly" | "annual"; amount_paise: number
  session_id: string | null; status: "pending" | "paid" | "closed"; created_at: string
}
type Db = ReturnType<typeof database>
type Gateway = ReturnType<typeof gateway>
type Json = Record<string, any>
const base = "https://sandbox.cashfree.com/pg"
const version = "2026-01-01"
const encoder = new TextEncoder()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const merchantPattern = /^pkcf_[0-9a-f]{32}$/

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const fail = (status: number, message: string): never => { throw new HttpError(status, message) }
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
function database() {
  return createClient(STAGING_SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

function checked<T>(result: { data: T; error: unknown }): T {
  if (result.error) throw result.error
  return result.data
}

function gateway() {
  const client = Deno.env.get("CASHFREE_CLIENT_ID")?.trim()
  const secret = Deno.env.get("CASHFREE_CLIENT_SECRET")?.trim()
  if (Deno.env.get("CASHFREE_ENV")?.trim() !== "sandbox" || !client || !secret)
    fail(503, "Cashfree Sandbox is not configured.")
  return {
    secret: secret!,
    async request(path: string, body?: Json, id?: string): Promise<any> {
      const headers = new Headers({
        "x-api-version": version, "x-client-id": client!, "x-client-secret": secret!,
        "content-type": "application/json", accept: "application/json",
      })
      if (id) headers.set("x-idempotency-key", id)
      let response: Response
      try {
        response = await fetch(`${base}${path}`, {
          method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body),
          redirect: "error", signal: AbortSignal.timeout(10_000),
        })
      } catch {
        return fail(503, "Cashfree Sandbox could not be reached. Retry using the same checkout ID.")
      }
      if (!response.ok) {
        console.warn("Cashfree Sandbox API rejected a request", response.status)
        if (response.status === 404 && !body) return fail(404, "Cashfree Sandbox has not found this checkout or payment.")
        return fail(502, "Cashfree Sandbox did not accept the request. Reconcile or retry with the same checkout ID.")
      }
      return await response.json()
    },
  }
}

async function readBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.length
    if (total > 128_000) {
      await reader.cancel()
      fail(413, "Request is too large.")
    }
    chunks.push(value)
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
  return result
}

function parse(raw: Uint8Array): Json {
  try {
    const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
    if (result && typeof result === "object" && !Array.isArray(result)) return result
  } catch { /* invalid JSON */ }
  return fail(400, "Invalid JSON request.")
}

export async function verifyWebhookSignature(raw: Uint8Array, timestamp: string, signature: string, secret: string, now = Date.now()) {
  if (!/^\d{10}(?:\d{3})?$/.test(timestamp) || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return false
  const time = Number(timestamp) * (timestamp.length === 10 ? 1000 : 1)
  if (time > now + 5 * 60_000 || time < now - 48 * 60 * 60_000) return false
  const prefix = encoder.encode(timestamp)
  const signed = new Uint8Array(prefix.length + raw.length)
  signed.set(prefix)
  signed.set(raw, prefix.length)
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  return await crypto.subtle.verify("HMAC", key, Uint8Array.from(atob(signature), (char) => char.charCodeAt(0)), signed)
}

function paise(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return NaN
  const str = String(value)
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(str)) return NaN
  const [rupees, fraction = ""] = str.split(".")
  return Number(rupees) * 100 + Number(fraction.padEnd(2, "0"))
}

function providerTime(value: unknown) {
  if (typeof value !== "string") return NaN
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T00:00:00+05:30`)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return NaN
  return Date.parse(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}+05:30`)
}

function identifier(value: unknown) {
  const id = typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)) ? String(value) : ""
  return /^[a-zA-Z0-9_.-]{1,128}$/.test(id) && id !== "." && id !== ".." ? id : ""
}

export function verifiedPayment(checkout: Pick<Checkout, "kind" | "merchant_id" | "amount_paise">, entity: Json, payment: Json) {
  const order = checkout.kind === "order"
  const amount = Number(checkout.amount_paise)
  if (payment.payment_status !== "SUCCESS" || (!order && payment.payment_type !== "CHARGE")) return null
  const id = identifier(payment.cf_payment_id)
  const start = order
    ? providerTime(payment.payment_completion_time || payment.payment_time)
    : providerTime(payment.payment_schedule_date || payment.payment_initiated_date)
  const matches = order
    ? entity.order_status === "PAID" && entity.order_id === checkout.merchant_id && entity.order_currency === "INR"
      && paise(entity.order_amount) === amount && payment.order_id === checkout.merchant_id
      && payment.payment_currency === "INR" && payment.is_captured === true
    : entity.subscription_id === checkout.merchant_id && payment.subscription_id === checkout.merchant_id
      && !!identifier(entity.cf_subscription_id) && identifier(entity.cf_subscription_id) === identifier(payment.cf_subscription_id)
      && entity.plan_details?.plan_type === "PERIODIC" && entity.plan_details?.plan_currency === "INR"
      && entity.plan_details?.plan_interval_type === "MONTH" && entity.plan_details?.plan_intervals === 1
      && paise(entity.plan_details?.plan_recurring_amount) === amount
      && (payment.payment_currency == null || payment.payment_currency === "INR")
  if (!matches || !id || !Number.isFinite(start) || paise(payment.payment_amount) !== amount)
    return fail(409, "Cashfree payment does not match its stored checkout.")
  return { id: `${checkout.kind}:${id}`, amount, start: new Date(start).toISOString() }
}

async function owner(request: Request, db: Db, businessId: unknown) {
  const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1]
  if (!token) return fail(401, "A business-owner session is required.")
  const result = await db.auth.getUser(token)
  if (result.error || !result.data.user) return fail(401, "A business-owner session is required.")
  const user = result.data.user
  if ((typeof businessId !== "number" && typeof businessId !== "string") || !/^\d{1,16}$/.test(String(businessId))
    || !Number.isSafeInteger(Number(businessId)) || Number(businessId) < 1) return fail(400, "Enter a valid business ID.")
  const [rows, subscription] = await Promise.all([
    db.from("kv_store_3a123995").select("key,value").in("key", [`profile:${user.id}`, `business:${businessId}`, `business-status:${businessId}`]),
    db.from("business_subscriptions").select("id,cashfree_sandbox").eq("business_id", businessId).eq("owner_user_id", user.id).maybeSingle(),
  ])
  const records = Object.fromEntries(checked(rows).map((row) => [row.key, row.value]))
  const profile = records[`profile:${user.id}`]
  const merchant = records[`business:${businessId}`]
  const sub = checked(subscription)
  if (profile?.role !== "business" || merchant?._ownerId !== user.id || !sub?.cashfree_sandbox ||
    records[`business-status:${businessId}`]?.paused === true) return fail(403, "Cashfree Sandbox is unavailable for this business.")
  return { user, profile, merchant, subscriptionId: sub.id }
}

const providerPath = (checkout: Checkout) => `${checkout.kind === "order" ? "/orders/" : "/subscriptions/"}${checkout.merchant_id}`

async function start(request: Request, db: Db, input: Json, kind: Checkout["kind"]) {
  const account = await owner(request, db, input.businessId)
  if (!uuid.test(input.requestId ?? "") || !uuid.test(input.tierPriceId ?? "")) return fail(400, "A valid request ID and published price ID are required.")
  const cf = gateway()
  const phone = String(account.profile.phone ?? "").replace(/^\+?91(?=\d{10}$)/, "")
  const email = account.user.email?.trim()
  if (!email || !/^\d{10}$/.test(phone)) return fail(409, "The test owner must have an email and an Indian mobile number.")
  const reserved = await db.rpc("perklyn_reserve_cashfree_sandbox", {
    p_business: Number(input.businessId), p_owner: account.user.id, p_price: input.tierPriceId, p_kind: kind, p_request: input.requestId,
  })
  if (reserved.error) {
    if (reserved.error.code === "23505") return fail(409, "A checkout already exists. Use its original request ID.")
    if (reserved.error.code === "P0001") return fail(409, reserved.error.message)
    throw reserved.error
  }
  const checkout = reserved.data as Checkout
  const result = (sessionId: string | null) => reply({
    environment: "sandbox", checkoutId: checkout.id, merchantId: checkout.merchant_id, kind,
    amountPaise: Number(checkout.amount_paise), currency: "INR", interval: checkout.interval,
    status: checkout.status, ...(checkout.status === "pending" ? { sessionId } : {}),
  })
  if (checkout.session_id || checkout.status !== "pending") return result(checkout.session_id)
  if (Date.now() - Date.parse(checkout.created_at) > 60 * 60_000)
    return fail(409, "This pending sandbox checkout needs reconciliation before another attempt.")
  const amount = Number(checkout.amount_paise) / 100
  const customer = { customer_name: String(account.profile.name || account.merchant.name || "Perklyn test owner").slice(0, 100),
    customer_email: email, customer_phone: phone }
  const returnUrl = `${STAGING_SITE_ORIGIN}/`
  const webhookUrl = `${STAGING_SUPABASE_URL}/functions/v1/cashfree-webhook`
  const expiry = new Date(Date.parse(checkout.created_at) + 2 * 60 * 60_000).toISOString()
  const entity = kind === "order" ? await cf.request("/orders", {
    order_id: checkout.merchant_id, order_amount: amount, order_currency: "INR",
    customer_details: { ...customer, customer_id: account.user.id },
    order_expiry_time: expiry, order_meta: { return_url: returnUrl, notify_url: webhookUrl },
  }, checkout.id) : await cf.request("/subscriptions", {
    subscription_id: checkout.merchant_id, customer_details: customer,
    plan_details: { plan_name: "Perklyn monthly Sandbox", plan_type: "PERIODIC", plan_currency: "INR",
      plan_amount: amount, plan_max_amount: amount, plan_intervals: 1, plan_interval_type: "MONTH" },
    authorization_details: { authorization_amount: 1, authorization_amount_refund: true, payment_methods: ["upi", "card"] },
    subscription_meta: { return_url: returnUrl, session_id_expiry: expiry },
    subscription_first_charge_time: new Date(Date.parse(checkout.created_at) + 24 * 60 * 60_000).toISOString(),
  }, checkout.id)
  const sessionId = kind === "order" ? entity.payment_session_id : entity.subscription_session_id
  if ((kind === "order" ? entity.order_id : entity.subscription_id) !== checkout.merchant_id ||
    typeof sessionId !== "string" || !sessionId) return fail(502, "Cashfree did not return the expected checkout session.")
  checked(await db.from("cashfree_sandbox_checkouts").update({ session_id: sessionId }).eq("id", checkout.id).eq("status", "pending"))
  return result(sessionId)
}

async function apply(db: Db, checkout: Checkout, payment: ReturnType<typeof verifiedPayment>, event: string | null, close = false) {
  return checked(await db.rpc("perklyn_apply_cashfree_sandbox", {
    p_checkout: checkout.id, p_event: event, p_payment: payment?.id ?? null,
    p_amount: payment?.amount ?? null, p_start: payment?.start ?? null, p_close: close,
  }))
}

async function reconcile(db: Db, cf: Gateway, checkout: Checkout, event: string | null, paymentId = "") {
  const path = providerPath(checkout)
  const entity = await cf.request(path)
  const isOrder = checkout.kind === "order"
  if ((isOrder ? entity.order_id : entity.subscription_id) !== checkout.merchant_id)
    return fail(409, "Cashfree returned a different checkout.")
  const terminal = isOrder
    ? ["EXPIRED", "TERMINATED"].includes(entity.order_status)
    : ["CANCELLED", "CUSTOMER_CANCELLED", "COMPLETED", "EXPIRED", "LINK_EXPIRED"].includes(entity.subscription_status)
  if (isOrder && entity.order_status !== "PAID") {
    if (event) return fail(503, "Cashfree has not confirmed the order payment yet.")
    return terminal ? await apply(db, checkout, null, null, true) : checkout.status
  }
  // Read the entire subscription history before closing a mandate (including a final charge).
  const usePaymentId = !terminal && paymentId
  const response = await cf.request(`${path}/payments${usePaymentId ? `/${encodeURIComponent(usePaymentId)}` : ""}`)
  const payments = usePaymentId ? [response] : response
  if (!Array.isArray(payments)) return fail(502, "Cashfree returned an unexpected payment response.")
  if (event && usePaymentId && payments[0]?.payment_status !== "SUCCESS")
    return fail(503, "Cashfree has not confirmed the payment yet.")
  const verified = payments.map((payment) => {
    if (usePaymentId && identifier(isOrder ? payment.cf_payment_id : payment.payment_id) !== usePaymentId)
      return fail(409, "Cashfree returned a different payment.")
    return verifiedPayment(checkout, entity, payment)
  }).filter((payment) => payment !== null).sort((a, b) => a.start.localeCompare(b.start))
  if (isOrder && verified.length !== 1) return fail(409, "Cashfree has not confirmed exactly one captured payment for this order.")
  if (event && verified.length === 1) return await apply(db, checkout, verified[0], event, terminal)
  let status: string = checkout.status
  for (const payment of verified) status = await apply(db, checkout, payment, null)
  if (event || terminal) status = await apply(db, checkout, null, event, terminal)
  return status
}

async function verify(request: Request, db: Db, input: Json) {
  const account = await owner(request, db, input.businessId)
  if (!uuid.test(input.checkoutId ?? "")) return fail(400, "A valid checkout ID is required.")
  const checkout = checked(await db.from("cashfree_sandbox_checkouts").select("*")
    .eq("id", input.checkoutId).eq("subscription_id", account.subscriptionId).maybeSingle()) as Checkout | null
  if (!checkout) return fail(404, "Checkout not found.")
  const status = await reconcile(db, gateway(), checkout, null)
  const access = checked(await db.from("business_subscriptions").select("current_period_end,tier_price_id")
    .eq("id", account.subscriptionId).single())
  return reply({ environment: "sandbox", checkoutId: checkout.id, status, subscription: access })
}

async function webhook(request: Request, db: Db, raw: Uint8Array) {
  const cf = gateway()
  if (!await verifyWebhookSignature(raw, request.headers.get("x-webhook-timestamp") ?? "", request.headers.get("x-webhook-signature") ?? "", cf.secret))
    return fail(401, "Invalid Cashfree webhook signature.")
  const body = parse(raw)
  const type = body.type
  const data = body.data ?? {}
  const order = type === "PAYMENT_SUCCESS_WEBHOOK"
  if (!order && !["SUBSCRIPTION_PAYMENT_SUCCESS", "SUBSCRIPTION_STATUS_CHANGED"].includes(type)) return reply({ ignored: true })
  const merchantId = order ? data.order?.order_id : (data.subscription_id ?? data.subscription_details?.subscription_id)
  if (typeof merchantId !== "string" || !merchantPattern.test(merchantId)) return reply({ ignored: true })
  const checkout = checked(await db.from("cashfree_sandbox_checkouts").select("*").eq("merchant_id", merchantId)
    .eq("kind", order ? "order" : "subscription").maybeSingle()) as Checkout | null
  if (!checkout) return reply({ ignored: true })
  const event = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(raw))), (b) => b.toString(16).padStart(2, "0")).join("")
  const existing = checked(await db.from("cashfree_sandbox_webhooks").select("event_key").eq("event_key", event).maybeSingle())
  if (existing) return reply({ duplicate: true })
  const paymentId = identifier(order ? data.payment?.cf_payment_id : data.payment_id)
  if ((order || type === "SUBSCRIPTION_PAYMENT_SUCCESS") && !paymentId) return fail(400, "Cashfree payment ID is missing.")
  try {
    await reconcile(db, cf, checkout, event, paymentId)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return fail(503, "Cashfree payment is not yet available for verification.")
    throw error
  }
  return reply({ received: true })
}

export function cashfreeHandler(action: Action) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return reply({ error: "Use POST." }, 405)
    if (!isStagingSupabaseUrl(Deno.env.get("SUPABASE_URL")))
      return reply({ error: "Cashfree is disabled outside the dedicated Perklyn Sandbox project." }, 503)
    try {
      const raw = await readBody(request)
      const db = database()
      if (action === "webhook") return await webhook(request, db, raw)
      const input = parse(raw)
      return action === "verify" ? await verify(request, db, input) : await start(request, db, input, action)
    } catch (error) {
      if (error instanceof HttpError) return reply({ error: error.message }, error.status)
      console.error("Cashfree Sandbox operation failed", action, (error as { code?: unknown })?.code ?? "unknown")
      return reply({ error: "Cashfree Sandbox is temporarily unavailable." }, 503)
    }
  }
}
