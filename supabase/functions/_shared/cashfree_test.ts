import { cashfreeHandler, verifiedPayment, verifyWebhookSignature } from "./cashfree.ts"
import { isStagingSupabaseUrl, STAGING_SITE_ORIGIN, STAGING_SUPABASE_URL } from "../server/staging_target.ts"

const check = (value: unknown) => { if (!value) throw new Error("Cashfree assertion failed") }
const rejects = (callback: () => unknown) => {
  try { callback() } catch { return }
  throw new Error("Expected checkout evidence to be rejected")
}
const merchant = "pkcf_123456789012345678901234567890ab"

Deno.test("Cashfree targets only staging and rejects another project before reading credentials", async () => {
  check(isStagingSupabaseUrl(STAGING_SUPABASE_URL))
  check(isStagingSupabaseUrl(`${STAGING_SUPABASE_URL}/`))
  check(!isStagingSupabaseUrl(`${STAGING_SUPABASE_URL}/different-path`))
  check(STAGING_SITE_ORIGIN === "https://staging.perklyn.in")
  const original = Deno.env.get("SUPABASE_URL")
  try {
    for (const url of ["https://alndspqybhpvejbsnqnk.supabase.co", `${STAGING_SUPABASE_URL}.example.test`]) {
      Deno.env.set("SUPABASE_URL", url)
      for (const action of ["order", "subscription", "verify", "webhook"] as const) {
        const rejected = await cashfreeHandler(action)(new Request("https://example.test/", { method: "POST" }))
        check(rejected.status === 503 && (await rejected.json()).error.includes("disabled outside"))
      }
    }
  } finally {
    if (original === undefined) Deno.env.delete("SUPABASE_URL")
    else Deno.env.set("SUPABASE_URL", original)
  }
})

Deno.test("Cashfree signatures cover raw bytes and reject stale deliveries", async () => {
  const encode = (v: string) => new TextEncoder().encode(v)
  const now = Date.parse("2026-04-01T12:00:00Z")
  const timestamp = String(now)
  const raw = '{"payment_amount": 299.00}'
  const key = await crypto.subtle.importKey("raw", encode("test-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signature = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(timestamp + raw)))))
  check(await verifyWebhookSignature(encode(raw), timestamp, signature, "test-secret", now))
  check(!await verifyWebhookSignature(encode('{"payment_amount":299}'), timestamp, signature, "test-secret", now))
  check(!await verifyWebhookSignature(encode(raw), timestamp, signature, "different", now))
  check(!await verifyWebhookSignature(encode(raw), timestamp, signature, "test-secret", now + 49 * 3_600_000))
})

Deno.test("one-time payment requires exact ownership, captured status, currency and price", () => {
  const checkout = { kind: "order" as const, merchant_id: merchant, amount_paise: 29900 }
  const order = { order_status: "PAID", order_id: merchant, order_currency: "INR", order_amount: 299 }
  const payment = { order_id: merchant, payment_status: "SUCCESS", is_captured: true, payment_currency: "INR",
    payment_amount: "299.00", cf_payment_id: "1234", payment_completion_time: "2026-04-01T15:02:00+05:30" }
  check(verifiedPayment(checkout, order, payment)?.id === "order:1234")
  check(verifiedPayment(checkout, order, { ...payment, payment_status: "PENDING" }) === null)
  for (const patch of [{ order_id: "different" }, { is_captured: false }, { payment_amount: 298.99 }, { payment_currency: "USD" }])
    rejects(() => verifiedPayment(checkout, order, { ...payment, ...patch }))
})

Deno.test("only a matching monthly periodic charge, never an authorization, grants access", () => {
  const checkout = { kind: "subscription" as const, merchant_id: merchant, amount_paise: 29900 }
  const subscription = { subscription_id: merchant, cf_subscription_id: "456", plan_details: {
    plan_type: "PERIODIC", plan_currency: "INR", plan_interval_type: "MONTH", plan_intervals: 1, plan_recurring_amount: 299,
  } }
  const payment = { subscription_id: merchant, cf_subscription_id: "456", payment_status: "SUCCESS", payment_type: "CHARGE",
    cf_payment_id: "1234", payment_amount: 299, payment_schedule_date: "2026-04-01" }
  check(verifiedPayment(checkout, subscription, payment)?.start === "2026-03-31T18:30:00.000Z")
  check(verifiedPayment(checkout, subscription, { ...payment, payment_type: "AUTH" }) === null)
  rejects(() => verifiedPayment(checkout, subscription, { ...payment, cf_subscription_id: "wrong" }))
  rejects(() => verifiedPayment(checkout, { ...subscription,
    plan_details: { ...subscription.plan_details, plan_interval_type: "YEAR" } }, payment))
})
