import { dodoSnapshot, isFreeDodoPayment, isInitialDodoPayment, paidDodoPeriod, providerUrl, validateDodoProduct, verifyDodoWebhook } from "./dodo.ts"
import { Hono } from "npm:hono@4.13.14"
import { registerDodoRoutes } from "./dodo_routes.ts"
import { matchesCatalogPrice, readPlanSettings, subscriptionCatalog } from "./subscription_catalog.ts"

const assert = (value: unknown, message = "Expected truthy value") => {
  if (!value) throw new Error(message)
}
const rejects = (fn: () => unknown) => {
  try { fn() } catch { return }
  throw new Error("Expected rejection")
}

Deno.test("Dodo checkout links allow only provider HTTPS", () => {
  assert(providerUrl("https://test.checkout.dodopayments.com/session/cks_1"))
  rejects(() => providerUrl("https://checkout.dodopayments.com.attacker.example/s"))
  rejects(() => providerUrl("http://checkout.dodopayments.com/s"))
})

Deno.test("Dodo products must map to the exact configured INR amount and cadence", () => {
  const product = { product_id: "pdt_1", is_recurring: true, price: {
    type: "recurring_price", currency: "INR", price: 29900, payment_frequency_count: 1,
    payment_frequency_interval: "Month", trial_period_days: 0, tax_inclusive: true,
  } }
  assert(validateDodoProduct(product, "pdt_1", "monthly", 29900, "INR"))
  rejects(() => validateDodoProduct(product, "pdt_1", "annual", 29900, "INR"))
  rejects(() => validateDodoProduct(product, "pdt_1", "monthly", 29901, "INR"))
  rejects(() => validateDodoProduct({ ...product, price: { ...product.price, currency: "USD" } }, "pdt_1", "monthly", 29900, "INR"))
  rejects(() => validateDodoProduct({ ...product, price: { ...product.price, trial_period_days: 7 } }, "pdt_1", "monthly", 29900, "INR"))
})

Deno.test("New checkout uses the saved INR price, not a legacy or stale price", () => {
  for (const plan of subscriptionCatalog) {
    assert(matchesCatalogPrice(plan, "monthly", "INR", plan.monthly))
    assert(matchesCatalogPrice(plan, "annual", "INR", plan.annual))
    assert(!matchesCatalogPrice(plan, "annual", "INR", plan.monthly))
    assert(!matchesCatalogPrice(plan, "monthly", "USD", plan.monthly))
  }
  const saved = readPlanSettings({ slug: "starter", name: "Base", description: "", draft_monthly_paise: 32500,
    draft_annual_paise: 269900, monthly_support_limit: 3, entitlements: ["loyalty", "rfid"] })
  assert(saved && matchesCatalogPrice(saved, "monthly", "INR", 32500))
  assert(saved && !matchesCatalogPrice(saved, "monthly", "INR", 29900))
  assert(saved?.supportLimit === 3 && saved.entitlements.join(",") === "rfid")
})

Deno.test("Dodo initial access requires the paid checkout, intended product and active subscription", () => {
  const attempt = { id: "attempt", session_id: "cks_1", product_id: "pdt_1" }
  const payment = { checkout_session_id: "cks_1", metadata: { perklyn_attempt_id: "attempt" }, status: "succeeded",
    currency: "USD", total_amount: 1080, charge_type: "new", subscription_id: "sub_1", customer: { customer_id: "cus_1" } }
  const subscription = { subscription_id: "sub_1", product_id: "pdt_1", recurring_pre_tax_amount: 1000, currency: "USD",
    customer: { customer_id: "cus_1" }, status: "active", next_billing_date: new Date(Date.now() + 86400_000).toISOString() }
  assert(isInitialDodoPayment(attempt, payment, subscription, 1000))
  assert(!isInitialDodoPayment(attempt, payment, subscription, 1000, "INR"))
  assert(isInitialDodoPayment(attempt, { ...payment, currency: "INR" }, { ...subscription, currency: "INR" }, 1000, "INR"))
  assert(!isInitialDodoPayment(attempt, { ...payment, status: "processing" }, subscription, 1000))
  assert(!isInitialDodoPayment(attempt, { ...payment, checkout_session_id: "cks_other" }, subscription, 1000))
  assert(!isInitialDodoPayment(attempt, payment, { ...subscription, product_id: "pdt_other" }, 1000))
  assert(!isInitialDodoPayment(attempt, payment, { ...subscription, status: "pending" }, 1000))
})

Deno.test("Free accounts require a verified one-time $0 payment tied to their signup", () => {
  const attempt = { id: "attempt", free_signup: true, signup_id: "signup", session_id: "cks_1", product_id: "pdt_free" }
  const payment = { checkout_session_id: "cks_1", metadata: { perklyn_attempt_id: "attempt" },
    status: "succeeded", currency: "USD", total_amount: 0, product_cart: [{ product_id: "pdt_free", quantity: 1 }] }
  assert(isFreeDodoPayment(attempt, payment))
  for (const invalid of [
    { status: "processing" }, { currency: "INR" }, { total_amount: 100 }, { checkout_session_id: "cks_other" },
    { metadata: {} }, { subscription_id: "sub_1" }, { product_cart: [{ product_id: "pdt_other", quantity: 1 }] },
  ]) assert(!isFreeDodoPayment(attempt, { ...payment, ...invalid }))
  assert(!isFreeDodoPayment({ ...attempt, free_signup: false }, payment))
})

Deno.test("Renewals only extend paid service and cancellation retains the period", () => {
  const end = "2026-12-31T00:00:00Z"
  const payment = { status: "succeeded", currency: "USD", total_amount: 1000, service_periods: [] }
  assert(!paidDodoPeriod(payment, "sub_1", end))
  assert(paidDodoPeriod({ ...payment, service_periods: [{ subscription_id: "sub_1", ends_at: end }] }, "sub_1", end))
  assert(paidDodoPeriod({ ...payment, currency: "INR", service_periods: [{ subscription_id: "sub_1", ends_at: end }] }, "sub_1", end, "INR"))
  assert(!paidDodoPeriod({ ...payment, service_periods: [{ subscription_id: "sub_1", ends_at: end }] }, "sub_1", end, "INR"))
  const cancelled = dodoSnapshot({ status: "active", cancel_at_next_billing_date: true, next_billing_date: end })
  assert(cancelled.p_status === "cancel_at_period_end" && Date.parse(cancelled.p_end!) === Date.parse(end))
  assert(dodoSnapshot({ status: "on_hold" }).p_status === "halted")
  assert(dodoSnapshot({ status: "unknown" }).p_status === "pending")
})

Deno.test("Dodo webhook verifies raw body and refuses modified or stale events", async () => {
  const encoder = new TextEncoder()
  const keyBytes = encoder.encode("a-test-only-webhook-key")
  const secret = `whsec_${btoa(String.fromCharCode(...keyBytes))}`
  const body = '{"type":"payment.succeeded"}'
  const id = "evt_test_1"
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const headers = async (time: number) => {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${time}.${body}`)))
    return new Headers({ "webhook-id": id, "webhook-timestamp": String(time),
      "webhook-signature": `v1,${btoa(String.fromCharCode(...bytes))}` })
  }
  const now = Math.floor(Date.now() / 1000)
  const signed = await headers(now)
  const old = await headers(now - 600)
  assert(verifyDodoWebhook(body, signed, secret).id === id)
  rejects(() => verifyDodoWebhook(`${body} `, signed, secret))
  rejects(() => verifyDodoWebhook(body, old, secret))
})

Deno.test("Subscription management requires an owner; diagnostics require an admin", async () => {
  const app = new Hono()
  const db = () => { throw new Error("Unauthorized request attempted a database write") }
  let authUser: { id: string } | null = null
  registerDodoRoutes(app, "/test", {
    adminClient: db,
    authenticatedUser: () => authUser,
    authenticatedAdmin: () => null,
    kv: { get: () => ({ _ownerId: "other-owner" }) },
  })
  const post = (path: string) => app.request(path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ businessId: 1 }),
  })
  assert((await post("/test/subscription/checkout")).status === 401)
  assert((await post("/test/subscription/portal")).status === 401)
  authUser = { id: "signed-in" }
  assert((await post("/test/subscription/checkout/confirm")).status === 404)
  assert((await post("/test/subscription/cancel")).status === 404)
  assert((await app.request("/test/admin/dodo-status")).status === 401)
  assert((await post("/test/admin/dodo-products/sync")).status === 401)
  assert((await post("/test/admin/subscription-tiers")).status === 404)
})
