import {
  cashfreeCheckoutPrice, cashfreeEnabled, cashfreeLiveWebhook, cashfreeOwnerEnabled, cashfreeProductionProject,
  cashfreeSignature, cashfreeVerifiedPayment, liveCashfree,
} from "./cashfree_live.ts"
import { resolveSubscriptionAccess } from "./subscription_access.ts"

const assert = (result: unknown, message = "Assertion failed") => { if (!result) throw new Error(message) }
const rejected = (action: () => unknown) => {
  try { action() } catch { return }
  throw new Error("Expected rejection")
}
const env = (values: Record<string, string>) => (key: string) => values[key]
const live = {
  CASHFREE_ENV: "production",
  SUPABASE_URL: `https://${cashfreeProductionProject}.supabase.co`,
  CASHFREE_CLIENT_ID: "fixture-id",
  CASHFREE_CLIENT_SECRET: "fixture-only",
}

Deno.test("defers all checkout to explicit live gates; pilot is tied to an owner business", async () => {
  assert(!cashfreeEnabled(env(live)))
  assert(!cashfreeEnabled(env({ ...live, CASHFREE_CHECKOUT_ENABLED: "true", SUPABASE_URL: "https://unrelated.supabase.co" })))
  assert(!cashfreeEnabled(env({ ...live, CASHFREE_CHECKOUT_ENABLED: "true", CASHFREE_ENV: "sandbox" })))
  assert(!cashfreeEnabled(env({ ...live, CASHFREE_CHECKOUT_ENABLED: "true", CASHFREE_CLIENT_ID: "TEST_fixture" })))
  const pilot = env({ ...live, CASHFREE_CHECKOUT_ENABLED: "pilot", CASHFREE_PILOT_BUSINESS_IDS: "13, 21" })
  assert(!cashfreeEnabled(pilot) && !cashfreeOwnerEnabled(1, pilot) && cashfreeOwnerEnabled(21, pilot))
  let called = false
  const mockFetch = ((url: string, request: RequestInit) => {
    assert(url === "https://api.cashfree.com/pg/orders")
    assert(new Headers(request.headers).get("x-api-version") === "2026-01-01")
    assert(new Headers(request.headers).get("x-idempotency-key") === "fixture-key")
    called = true
    return Promise.resolve(Response.json({ ok: true }))
  }) as typeof fetch
  await liveCashfree(env(live), mockFetch).request("/orders", {}, "fixture-key")
  assert(called, "Recovery must continue while new checkout is disabled")
})

Deno.test("only published tax-inclusive INR price rows are offerable", () => {
  const now = Date.parse("2026-05-02T00:00:00Z")
  const row = { tax_inclusive: true, currency: "INR", published_at: "2026-04-01" }
  assert(cashfreeCheckoutPrice(row, now))
  assert(!cashfreeCheckoutPrice({ ...row, tax_inclusive: false }, now))
  assert(!cashfreeCheckoutPrice({ ...row, retired_at: "2026-04-02" }, now))
  assert(!cashfreeCheckoutPrice({ ...row, published_at: "2026-06-02" }, now))
  assert(!cashfreeCheckoutPrice({ ...row, currency: "USD" }, now))
})

const order = { kind: "order" as const, merchant_id: "perklyn-fixture", amount_paise: 29900 }
const orderEntity = { order_id: order.merchant_id, order_status: "PAID", order_currency: "INR", order_amount: 299 }
const orderPayment = { cf_payment_id: "42", order_id: order.merchant_id, payment_status: "SUCCESS",
  payment_currency: "INR", payment_amount: 299, is_captured: true, payment_time: "2026-05-01T12:00:00+05:30" }

Deno.test("requires captured, matched orders with exact paise and currency", () => {
  assert(cashfreeVerifiedPayment(order, orderEntity, orderPayment)?.amount === 29900)
  assert(!cashfreeVerifiedPayment(order, orderEntity, { ...orderPayment, payment_status: "PENDING" }))
  for (const changes of [{ order_id: "different" }, { payment_amount: 298.99 }, { payment_currency: "USD" }, { is_captured: false }]) {
    rejected(() => cashfreeVerifiedPayment(order, orderEntity, { ...orderPayment, ...changes }))
  }
})

Deno.test("ignores authorization and accepts only the exact matched recurring charge", () => {
  const checkout = { ...order, kind: "subscription" as const }
  const entity = { subscription_id: order.merchant_id, cf_subscription_id: "53",
    plan_details: { plan_type: "PERIODIC", plan_currency: "INR", plan_interval_type: "MONTH",
      plan_intervals: 1, plan_recurring_amount: 299 } }
  const payment = { cf_payment_id: "55", cf_subscription_id: "53", subscription_id: order.merchant_id,
    payment_status: "SUCCESS", payment_type: "CHARGE", payment_amount: 299,
    payment_initiated_date: "2026-05-01T12:00:00+05:30", payment_schedule_date: "2026-05-01T00:00:00+05:30" }
  assert(cashfreeVerifiedPayment(checkout, entity, { ...payment, payment_type: "AUTH", payment_amount: 1 }) === null)
  assert(cashfreeVerifiedPayment(checkout, entity, payment)?.id === "subscription:55")
  rejected(() => cashfreeVerifiedPayment(checkout, entity, { ...payment, cf_subscription_id: "59" }))
  rejected(() => cashfreeVerifiedPayment(checkout, { ...entity, plan_details: { ...entity.plan_details, plan_interval_type: "YEAR" } }, payment))
})

Deno.test("Cashfree access does not inherit legacy grace or authorization rules", () => {
  const now = Date.parse("2026-05-01T12:00:00Z")
  const base = { payment_required: true, cashfree_billing: "subscription", status: "active",
    current_period_start: "2026-04-01", grace_ends_at: "2026-07-01" }
  assert(!resolveSubscriptionAccess({ ...base, status: "authenticated" }, undefined, now).active)
  assert(!resolveSubscriptionAccess({ ...base, current_period_end: "2026-04-30" }, undefined, now).active)
  assert(resolveSubscriptionAccess({ ...base, cancel_at_period_end: true, current_period_end: "2026-06-01" }, undefined, now).active)
})

Deno.test("checks raw webhook bytes and timestamp before touching the database", async () => {
  const now = Date.now()
  const stamp = String(now)
  const encoder = new TextEncoder()
  const body = '{"type":"PAYMENT_SUCCESS_WEBHOOK"}'
  const key = await crypto.subtle.importKey("raw", encoder.encode(live.CASHFREE_CLIENT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const hash = await crypto.subtle.sign("HMAC", key, encoder.encode(stamp + body))
  const signature = btoa(String.fromCharCode(...new Uint8Array(hash)))
  assert(await cashfreeSignature(encoder.encode(body), stamp, signature, live.CASHFREE_CLIENT_SECRET, now))
  assert(!await cashfreeSignature(encoder.encode(`${body} `), stamp, signature, live.CASHFREE_CLIENT_SECRET, now))
  assert(!await cashfreeSignature(encoder.encode(body), stamp, signature, live.CASHFREE_CLIENT_SECRET, now + 49 * 3600_000))
  const previous = new Map(Object.keys(live).map(key => [key, Deno.env.get(key)]))
  try {
    for (const [name, value] of Object.entries(live)) Deno.env.set(name, value)
    const response = await cashfreeLiveWebhook(new Request("https://local.invalid", { method: "POST", body }),
      () => { throw new Error("Unsigned webhook reached database") })
    assert(response.status === 401)
  } finally {
    for (const [name, value] of previous) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value)
  }
})
