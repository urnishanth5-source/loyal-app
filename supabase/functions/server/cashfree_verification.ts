const encoder = new TextEncoder()
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
type Json = Record<string, any>
type Checkout = { kind: "order" | "subscription"; merchant_id: string; amount_paise: number }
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
