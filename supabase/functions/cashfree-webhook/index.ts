import { verifyWebhookSignature } from "../server/cashfree_verification.ts"
import { billingSiteOrigin, isMainSupabaseUrl, isStagingSupabaseUrl } from "../server/staging_target.ts"

// Cashfree cannot supply a Supabase JWT. This public function accepts only
// signed webhooks; the application function retains platform JWT checks.
Deno.serve(async (request) => {
  const url = Deno.env.get("SUPABASE_URL")
  const path = new URL(request.url)
  if (path.pathname.endsWith("/cashfree-webhook/return")) {
    if (request.method !== "GET" && request.method !== "POST")
      return new Response("Method not allowed", { status: 405 })
    const origin = billingSiteOrigin(url)
    if (!origin) return new Response("Return unavailable", { status: 404 })
    const flow = path.searchParams.get("flow") === "signup" ? "signup" : "subscription"
    return Response.redirect(`${origin}/?cashfree_return=${flow}`, 303)
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 })
  if ((!isMainSupabaseUrl(url) && !isStagingSupabaseUrl(url)) ||
      Deno.env.get("CASHFREE_ENV") !== "sandbox" ||
      Deno.env.get("CASHFREE_CHECKOUT_ENABLED") !== "true")
    return new Response("Webhook unavailable", { status: 503 })
  const secret = Deno.env.get("CASHFREE_CLIENT_SECRET")
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")
  if (!secret || !anonKey) return new Response("Webhook unavailable", { status: 503 })
  const raw = new Uint8Array(await request.arrayBuffer())
  if (raw.length > 128000) return new Response("Payload too large", { status: 413 })
  const timestamp = request.headers.get("x-webhook-timestamp") ?? ""
  const signature = request.headers.get("x-webhook-signature") ?? ""
  if (!await verifyWebhookSignature(raw, timestamp, signature, secret))
    return new Response("Invalid signature", { status: 401 })
  try {
    const response = await fetch(`${url!.replace(/\/$/, "")}/functions/v1/make-server-3a123995/payments/cashfree/webhook`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${anonKey}`,
        apikey: anonKey,
        "Content-Type": "application/json",
        "x-webhook-timestamp": timestamp,
        "x-webhook-signature": signature,
      },
      body: raw,
      signal: AbortSignal.timeout(15000),
    })
    return new Response(response.ok ? "OK" : "Retry", { status: response.ok ? 200 : 503 })
  } catch {
    return new Response("Retry", { status: 503 })
  }
})
