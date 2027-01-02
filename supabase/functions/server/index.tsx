import { Hono } from "npm:hono@4.13.14"
import { cors } from "npm:hono@4.13.14/cors"
import { createClient } from "jsr:@supabase/supabase-js@2.49.8"
import webpush from "npm:web-push@3.6.7"
import * as kv from "./kv_store.tsx"
import { dodoMode, dodoRequest, dodoSubscriptions } from "./dodo.ts"
import { registerDodoRoutes } from "./dodo_routes.ts"
import { registerCashfreeRoutes } from "./cashfree_routes.ts"
import { registerStorefrontRoutes } from "./storefront_routes.ts"
import { currentWorker, currentWorkerCapability, registerWorkerRoutes, workerDbHeaders } from "./worker_routes.ts"
import { matchesCatalogPrice, readPlanSettings } from "./subscription_catalog.ts"
import { registerPlanAdminRoutes } from "./plan_admin_routes.ts"
import { readRewardCoupon, rewardCouponAmount } from "./reward_coupon.ts"
import { invoiceEditAmounts } from "./billing_invoice_edit.ts"
import { replayStockMovement, type StockMovementEvent } from "./stock_movement.ts"
import { defaultStockMovementRules, parseStockAddedDate, validStockMovementRules } from "./stock_movement_rules.ts"
import { requireSignupOtp, sendSignupOtp, SignupOtpError, signupOtpIdentity } from "./signup_otp.ts"
import {
  allSubscriptionCapabilities,
  resolveSubscriptionAccess,
  safeEntitlements,
  subscriptionCapabilities,
  type SubscriptionCapability,
} from "./subscription_access.ts"

const app = new Hono()
const prefix = "/make-server-3a123995"
const adminClient = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { global: { headers: workerDbHeaders() } },
  )
const normalizePhone = (phone: string) => phone.replace(/\D/g, "")
const cleanText = (value: unknown, maxLength: number) =>
  String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, maxLength)
const legacyAccountEmail = (phone: string, role: string) =>
  `${role}_phone_${normalizePhone(phone)}@loyaltyhub.local`

const authenticatedUser = async (c: any) => {
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "")
  if (!token) return null
  const { data, error } = await adminClient().auth.getUser(token)
  return error ? null : data.user
}

const businessOperationActor = async (c: any) => {
  const worker = currentWorker()
  if (worker) return { actorType: "worker" as const, actorId: worker.id, businessId: worker.business_id, businessOwnerId: worker.owner_id, capability: currentWorkerCapability() }
  const user = await authenticatedUser(c)
  return user ? { actorType: "owner" as const, actorId: user.id, businessOwnerId: user.id } : null
}

const checkRateLimit = async (
  bucket: string,
  identifier: string,
  limit: number,
  windowMs: number,
) => {
  const key = `rate:${bucket}:${identifier}`
  const now = Date.now()
  const current = await kv.get(key)
  if (!current || current.resetAt <= now) {
    await kv.set(key, { count: 1, resetAt: now + windowMs })
    return true
  }
  if (current.count >= limit) return false
  await kv.set(key, { ...current, count: current.count + 1 })
  return true
}

type NotificationCategory = "loyaltyActivity" | "businessUpdates" | "businessOperations"
type NotificationPayload = {
  type: "points_changed" | "reward_claimed" | "reward_verified" | "member_joined" | "business_broadcast" | "nfc_points_claimed" | "reward_delivery_sent" | "reward_delivery_refunded"
  category: NotificationCategory
  title: string
  body: string
  businessId?: number
  businessName?: string
  claimCode?: string
  data?: Record<string, string | number | boolean>
}

const notificationDefaults = (role: string) => ({
  pushEnabled: false,
  loyaltyActivity: role === "customer",
  businessUpdates: role === "customer",
  businessOperations: role === "business",
  updatedAt: new Date().toISOString(),
})

const getNotificationPreferences = async (userId: string, role: string) => ({
  ...notificationDefaults(role),
  ...((await kv.get(`notification-preferences:${userId}`)) ?? {}),
})

const hashText = async (value: string) => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  )
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

const secureTextEqual = async (left: string, right: string) => {
  const [leftHash, rightHash] = await Promise.all([
    hashText(left),
    hashText(right),
  ])
  let difference = leftHash.length ^ rightHash.length
  const length = Math.max(leftHash.length, rightHash.length)
  for (let index = 0; index < length; index += 1)
    difference |=
      (leftHash.charCodeAt(index) || 0) ^ (rightHash.charCodeAt(index) || 0)
  return difference === 0
}

const threeDaysMs = 3 * 24 * 60 * 60 * 1000
const validUuid = (value: unknown) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value ?? ""),
  )
const subscriptionForBusiness = async (businessId: number) => {
  const { data, error } = await adminClient()
    .from("business_subscriptions")
    .select("*,subscription_tiers(*)")
    .eq("business_id", businessId)
    .maybeSingle()
  if (error) {
    if (error.code === "42P01" || error.code === "PGRST205")
      return null
    throw error
  }
  return data
}
const effectiveSubscriptionAccess = async (
  businessId: number,
  capability?: SubscriptionCapability,
  knownStatus?: Awaited<ReturnType<typeof businessStatus>>,
) => {
  const subscription = await subscriptionForBusiness(businessId)
  const manual = !subscription?.payment_required || (subscription.signup_method === "admin_converted" && !subscription.tier_id)
    ? knownStatus ?? await businessStatus(businessId)
    : undefined
  return resolveSubscriptionAccess(subscription, capability, Date.now(), manual)
}
const subscriptionResponse = (access: any) => {
  const subscription = access?.subscription
  return {
    required: Boolean(subscription?.payment_required),
    effectiveAccess: Boolean(access?.active),
    exempt: Boolean(access?.exempt),
    reason: String(access?.reason ?? ""),
    signupMethod: subscription?.signup_method ?? "grandfathered",
    status: subscription?.status ?? "exempt",
    tierName: subscription?.subscription_tiers?.name ?? "",
    entitlements: access?.entitlements ?? allSubscriptionCapabilities,
    monthlySupportLimit: access?.monthlySupportLimit ?? 0,
    interval: subscription?.interval ?? null,
    currentPeriodEnd: subscription?.current_period_end ?? null,
    graceEndsAt: subscription?.grace_ends_at ?? null,
    cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
    accessOverride: subscription?.access_override ?? "none",
    pendingTierPriceId: subscription?.pending_tier_price_id ?? null,
    cashfreeBilling: subscription?.cashfree_billing ?? null,
    cashfreeRenewing: Boolean(subscription?.cashfree_renewing),
    ...(subscription?.cashfree_sandbox ? { cashfreeSandbox: true } : {}),
    canStartCheckout: false,
  }
}

const sanitizeStateValue = (
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
  fieldName = "",
): unknown => {
  if (depth > 8) throw new Error("Account data is nested too deeply.")
  if (value == null || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : 0
  if (typeof value === "string") {
    if (fieldName === "logo" && value.startsWith("data:image/")) {
      if (value.length > 100_000)
        throw new Error("The business logo is too large.")
      return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(
        value,
      )
        ? value
        : "/perklyn-logo.svg"
    }
    return cleanText(value, fieldName === "logo" ? 2_000 : 5_000)
  }
  if (typeof value !== "object")
    throw new Error("Account data contains an unsupported value.")
  if (seen.has(value))
    throw new Error("Account data contains a circular value.")
  seen.add(value)
  if (Array.isArray(value)) {
    if (value.length > 500)
      throw new Error("Account data contains too many items.")
    const sanitized = value.map((item) =>
      sanitizeStateValue(item, depth + 1, seen, ""),
    )
    seen.delete(value)
    return sanitized
  }
  const entries = Object.entries(value)
  if (entries.length > 100)
    throw new Error("Account data contains too many fields.")
  const sanitized: Record<string, unknown> = {}
  for (const [key, item] of entries) {
    if (["__proto__", "constructor", "prototype"].includes(key)) continue
    sanitized[cleanText(key, 80)] = sanitizeStateValue(
      item,
      depth + 1,
      seen,
      key,
    )
  }
  seen.delete(value)
  return sanitized
}

const businessStatus = async (businessId: number) =>
  (await kv.get(`business-status:${businessId}`)) ?? {
    businessId,
    paused: false,
    billingEnabled: true,
    accountsEnabled: true,
  }

const activeBusiness = async (businessId: number, capability?: SubscriptionCapability) => {
  const [business, status] = await Promise.all([
    kv.get(`business:${businessId}`),
    businessStatus(businessId),
  ])
  const subscriptionAccess = business && !status.paused ? await effectiveSubscriptionAccess(businessId, capability, status) : null
  return subscriptionAccess?.active
    ? business
    : null
}

const partitionBusinessAccess = async (businesses: any[]) => {
  const checked = await Promise.all(
    businesses.map(async (business: any) => {
      const status = await businessStatus(Number(business.id))
      const subscriptionAccess = await effectiveSubscriptionAccess(Number(business.id), undefined, status)
      return {
        business,
        status,
        subscriptionAccess,
        paused: Boolean(status.paused),
        restricted: !status.paused && !subscriptionAccess.active,
      }
    }),
  )
  return {
    active: checked
      .filter((item) => !item.paused && !item.restricted)
      .map((item) => ({
        ...item.business,
        billingEnabled: item.subscriptionAccess.entitlements.includes("billing"),
        accountsEnabled: item.subscriptionAccess.entitlements.includes("accounts"),
        subscription: subscriptionResponse(item.subscriptionAccess),
      })),
    paused: checked.filter((item) => item.paused).map((item) => item.business),
    restricted: checked
      .filter((item) => item.restricted)
      .map((item) => ({
        ...item.business,
        billingEnabled: item.subscriptionAccess.entitlements.includes("billing"),
        accountsEnabled: item.subscriptionAccess.entitlements.includes("accounts"),
        subscription: subscriptionResponse(item.subscriptionAccess),
      })),
  }
}

const authenticatedAdmin = async (c: any) => {
  const token = c.req.header("X-Admin-Token")
  if (!token) return null
  const tokenHash = await hashText(token)
  const session = await kv.get(`admin-session:${tokenHash}`)
  if (!session || Number(session.expiresAt) <= Date.now()) {
    if (session) await kv.del(`admin-session:${tokenHash}`)
    return null
  }
  return { ...session, tokenHash }
}

const resolveCustomerUser = async (phone: string) => {
  const login = await kv.get(`login:customer:${normalizePhone(phone)}`)
  return login?.userId ? { userId: String(login.userId) } : null
}

const trimInboxNotifications = async (userId: string) => {
  const retained = await kv.getByPrefix(`notification:${userId}:`)
  const overflow = retained
    .sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(100)
    .filter((item: any) => item._key)
  await Promise.all(overflow.map((item: any) => kv.del(item._key)))
}

const saveInboxNotification = async (
  userId: string,
  payload: NotificationPayload,
) => {
  const id = crypto.randomUUID()
  const createdAt = new Date().toISOString()
  const key = `notification:${userId}:${Date.now()}:${id}`
  const notification = {
    id,
    userId,
    ...payload,
    readAt: null,
    createdAt,
    _key: key,
  }
  await kv.set(key, notification)
  background(trimInboxNotifications(userId))
  return notification
}

const configureWebPush = () => {
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY")
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY")
  const subject = Deno.env.get("VAPID_SUBJECT") || "https://www.perklyn.in"
  if (!publicKey || !privateKey) return false
  webpush.setVapidDetails(subject, publicKey, privateKey)
  return true
}

const sendPushesToUser = async (userId: string, notification: any) => {
  if (!configureWebPush()) return { attempted: 0, delivered: 0, removed: 0 }
  const subscriptions = await kv.getByPrefix(`push-subscription:${userId}:`)
  let delivered = 0
  let removed = 0
  for (let start = 0; start < subscriptions.length; start += 25) {
    const batch = subscriptions.slice(start, start + 25)
    await Promise.allSettled(
      batch.map(async (stored: any) => {
        try {
          await webpush.sendNotification(
            { endpoint: stored.endpoint, keys: stored.keys },
            JSON.stringify({
              id: notification.id,
              type: notification.type,
              title: notification.title,
              body: notification.body,
              tag: `perklyn-${notification.id}`,
              url: `/?notification=${notification.id}`,
              businessId: notification.businessId,
              createdAt: notification.createdAt,
            }),
          )
          delivered += 1
        } catch (error: any) {
          if (error?.statusCode === 404 || error?.statusCode === 410) {
            await kv.del(`push-subscription:${userId}:${stored.id}`)
            removed += 1
            return
          }
          throw error
        }
      }),
    )
  }
  return { attempted: subscriptions.length, delivered, removed }
}

const dispatchNotification = async (
  userId: string,
  role: string,
  payload: NotificationPayload,
) => {
  const preferences = await getNotificationPreferences(userId, role)
  if (!preferences[payload.category]) return null
  const notification = await saveInboxNotification(userId, payload)
  const delivery = preferences.pushEnabled
    ? await sendPushesToUser(userId, notification)
    : { attempted: 0, delivered: 0, removed: 0 }
  return { notification, delivery }
}

const background = (promise: Promise<unknown>) => {
  const runtime = (globalThis as any).EdgeRuntime
  if (runtime?.waitUntil) runtime.waitUntil(promise)
  else promise.catch(() => {})
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;")

const sendWelcomeEmail = async ({
  userId,
  name,
  email,
  role,
}: {
  userId: string
  name: string
  email: string
  role: string
}) => {
  const deliveryKey = `welcome-email:${userId}`
  try {
    if (await kv.get(deliveryKey)) return

    const apiKey = Deno.env.get("RESEND_API_KEY")?.trim()
    const from =
      Deno.env.get("RESEND_FROM_EMAIL")?.trim() ||
      "Perklyn <welcome@perklyn.in>"
    if (!apiKey) {
      console.error("Welcome email skipped: RESEND_API_KEY is not configured.")
      return
    }

    const safeName = escapeHtml(name)
    const safeEmail = escapeHtml(email)
    const accountLabel = role === "business" ? "business" : "customer"
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [email],
        reply_to: "nishanth@perklyn.in",
        subject: "Welcome to Perklyn",
        text: `Hi ${name},\n\nWelcome to Perklyn. Your ${accountLabel} account has been created successfully with ${email}.\n\nYou can now sign in securely and start using Perklyn.\n\nIf you did not create this account, contact nishanth@perklyn.in.\n\nPerklyn\nEvery visit. More rewarding.`,
        html: `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#f7f3ff;font-family:Arial,sans-serif;color:#15172e">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f3ff;padding:32px 16px">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;overflow:hidden;border:1px solid #eadcff;border-radius:24px;background:#ffffff;box-shadow:0 20px 50px rgba(76,29,149,.12)">
            <tr>
              <td style="padding:32px;background:linear-gradient(135deg,#43206f,#7c2ae8 58%,#ff4fa3);color:#ffffff">
                <div style="font-size:13px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;opacity:.8">Perklyn</div>
                <h1 style="margin:14px 0 0;font-size:36px;line-height:1.05;letter-spacing:-.04em">Welcome to more rewarding visits.</h1>
              </td>
            </tr>
            <tr>
              <td style="padding:32px">
                <p style="margin:0 0 18px;font-size:18px;line-height:1.6">Hi <strong>${safeName}</strong>,</p>
                <p style="margin:0 0 22px;color:#555873;font-size:15px;line-height:1.7">Your Perklyn ${accountLabel} account has been created successfully. You can now sign in securely and start using your loyalty experience.</p>
                <div style="margin:0 0 24px;padding:16px 18px;border:1px solid #eadcff;border-radius:14px;background:#faf7ff">
                  <div style="margin-bottom:6px;color:#7a6d89;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase">Registered email</div>
                  <div style="font-size:15px;font-weight:700">${safeEmail}</div>
                </div>
                <a href="https://www.perklyn.in" style="display:inline-block;padding:13px 20px;border-radius:999px;background:#15172e;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none">Open Perklyn</a>
                <p style="margin:28px 0 0;color:#77758a;font-size:12px;line-height:1.6">If you did not create this account, contact <a href="mailto:nishanth@perklyn.in" style="color:#6930b8">nishanth@perklyn.in</a>.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 32px;border-top:1px solid #f0e8fa;color:#8a8294;font-size:11px">Perklyn · Every visit. More rewarding.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`,
      }),
    })

    if (!response.ok) {
      console.error(
        `Welcome email failed with Resend status ${response.status}.`,
      )
      return
    }
    const result = await response.json().catch(() => ({}))
    await kv.set(deliveryKey, {
      messageId: result.id ?? null,
      sentAt: new Date().toISOString(),
    })
  } catch (error) {
    console.error(
      "Welcome email delivery failed without affecting account creation.",
      error instanceof Error ? error.message : "Unknown email error",
    )
  }
}

const sendAccountDeletionRequest = async ({
  accountType,
  registeredContact,
  note,
}: {
  accountType: "customer" | "business"
  registeredContact: string
  note: string
}) => {
  const apiKey = Deno.env.get("RESEND_API_KEY")?.trim()
  const from =
    Deno.env.get("RESEND_FROM_EMAIL")?.trim() ||
    "Perklyn <welcome@perklyn.in>"
  if (!apiKey)
    throw new Error(
      "Account deletion email is not configured. Email nishanth@perklyn.in directly.",
    )
  const subject = `Perklyn ${accountType} account deletion request`
  const text = [
    "A new Perklyn account deletion request was submitted.",
    "",
    `Account type: ${accountType}`,
    `Registered email or phone: ${registeredContact}`,
    note ? `Additional details: ${note}` : "",
    "",
    "Verify account ownership before deleting any account or associated data.",
  ]
    .filter(Boolean)
    .join("\n")
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: ["nishanth@perklyn.in"],
      reply_to: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(registeredContact)
        ? registeredContact
        : "nishanth@perklyn.in",
      subject,
      text,
      html: `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px;background:#f7f3ff;font-family:Arial,sans-serif;color:#28143f">
    <div style="max-width:620px;margin:0 auto;padding:30px;border:1px solid #eadcff;border-radius:20px;background:#fff">
      <div style="color:#7b23c7;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase">Perklyn privacy request</div>
      <h1 style="margin:12px 0 24px;font-size:28px">Account deletion request</h1>
      <p><strong>Account type:</strong> ${escapeHtml(accountType)}</p>
      <p><strong>Registered email or phone:</strong> ${escapeHtml(registeredContact)}</p>
      ${
        note
          ? `<p><strong>Additional details:</strong><br>${escapeHtml(note).replace(/\n/g, "<br>")}</p>`
          : ""
      }
      <p style="margin-top:28px;padding:16px;border-radius:12px;background:#fff5f7;color:#713348">Verify account ownership before deleting any account or associated data.</p>
    </div>
  </body>
</html>`,
    }),
  })
  if (!response.ok) {
    const result = await response.json().catch(() => ({}))
    console.error("Account deletion email delivery failed", {
      status: response.status,
      message: cleanText(result?.message ?? result?.error?.message, 200),
    })
    throw new Error(
      "The deletion request could not be emailed right now. Email nishanth@perklyn.in directly.",
    )
  }
}

const indexBusinessMember = async (
  businessId: number,
  customer: {
    phone: string
    name?: string
  },
  customerUserId?: string,
) => {
  const normalizedPhone = normalizePhone(customer.phone)
  if (!normalizedPhone) return
  const key = `business-member:${businessId}:${normalizedPhone}`
  const existing = await kv.get(key)
  await kv.set(key, {
    businessId,
    phone: customer.phone,
    normalizedPhone,
    customerName: customer.name ?? existing?.customerName ?? "Perklyn member",
    customerUserId: customerUserId ?? existing?.customerUserId,
    joinedAt: existing?.joinedAt ?? new Date().toISOString(),
  })
}

const billingAccessMessage =
  "Billing access is disabled. Contact the Perklyn service department at +91 7010113277 or nishanth@perklyn.in."
const accountsAccessMessage =
  "Accounts access is disabled. Contact the Perklyn service department at +91 7010113277 or nishanth@perklyn.in."

const ownedBusiness = async (
  businessId: number,
  userId: string,
  capability?: SubscriptionCapability,
) => {
  const business = await kv.get(`business:${businessId}`)
  if (business?._ownerId !== userId) return null
  const status = await businessStatus(businessId)
  if (status.paused) return null
  return (await effectiveSubscriptionAccess(businessId, capability, status)).active ? business : null
}

const validNfcToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token)
const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
}
const nfcRpc = async (name: string, parameters: Record<string, unknown>) => {
  const { data, error } = await adminClient().rpc(name, parameters)
  if (error) throw error
  return data
}
const currentNfcIssue = async (card: any) => {
  const active = await kv.get(`nfc-active:${card.id}`)
  const issue = active?.currentIssueKey
    ? await kv.get(active.currentIssueKey)
    : null
  if (
    issue?.status === "pending" &&
    new Date(issue.expiresAt).getTime() <= Date.now()
  ) {
    if (currentWorker()) return { ...issue, status: "expired" }
    const result = await nfcRpc("perklyn_cancel_nfc_issue", {
      p_active_key: `nfc-active:${card.id}`,
      p_issue_key: active.currentIssueKey,
      p_owner_id: card.ownerId,
    })
    return result?.issue ?? { ...issue, status: "expired" }
  }
  return issue
}

const reconcileNfcClaim = async (
  issue: any,
  balance: number,
  nfcPoints: number,
) => {
  if (await kv.get(`nfc-reconciled:${issue.id}`)) return
  const ownerState = (await kv.get(`state:${issue.ownerId}`)) ?? {}
  const customers = Array.isArray(ownerState.customers)
    ? ownerState.customers
    : []
  const customer = {
    id: Date.now(),
    name: issue.claimedCustomerName,
    phone: issue.claimedCustomerPhone,
    points: balance,
    nfcPoints,
    reward: "Welcome reward",
    joined: "Just now",
  }
  ownerState.customers = customers.some(
    (item: any) =>
      normalizePhone(item.phone) === normalizePhone(customer.phone),
  )
    ? customers.map((item: any) =>
        normalizePhone(item.phone) === normalizePhone(customer.phone)
          ? { ...item, points: balance, nfcPoints }
          : item,
      )
    : [customer, ...customers]
  const activity = {
    id: `nfc:${issue.id}`,
    businessId: issue.businessId,
    customerName: issue.claimedCustomerName,
    phone: issue.claimedCustomerPhone,
    type: "nfc_issued",
    source: "nfc",
    points: issue.amount,
    description: issue.reason
      ? `NFC points issued: ${issue.reason}`
      : "Points issued by NFC",
    occurredAt: issue.claimedAt,
  }
  const activities = Array.isArray(ownerState.activities)
    ? ownerState.activities
    : []
  ownerState.activities = activities.some(
    (item: any) => item.id === activity.id,
  )
    ? activities
    : [activity, ...activities]
  await kv.set(`state:${issue.ownerId}`, ownerState)
  await kv.set(`audit:${issue.businessId}:nfc:${issue.id}`, activity)
  await indexBusinessMember(
    Number(issue.businessId),
    { phone: issue.claimedCustomerPhone, name: issue.claimedCustomerName },
    issue.claimedByUserId,
  )
  await kv.set(`nfc-reconciled:${issue.id}`, {
    reconciledAt: new Date().toISOString(),
  })
}

const validRfidIdentifier = (value: string) =>
  /^[A-Za-z0-9:_-]{4,80}$/.test(value)
const maskRfidIdentifier = (value: string) =>
  value.length <= 6
    ? `••${value.slice(-2)}`
    : `${value.slice(0, 3)}••••${value.slice(-3)}`
const maskPhone = (value: string) => {
  const digits = normalizePhone(value)
  return digits.length < 5
    ? "••••"
    : `${digits.slice(0, 2)}${"•".repeat(Math.max(4, digits.length - 4))}${digits.slice(-2)}`
}
const rfidCardKey = async (businessId: number, identifier: string) =>
  `rfid-card:${businessId}:${await hashText(identifier.trim().toUpperCase())}`
const rfidRegistryKey = async (identifier: string) =>
  `rfid-identifier:${await hashText(identifier.trim().toUpperCase())}`
const validGstRates = new Set([0, 500, 1200, 1800, 2800])
const validPaymentModes = new Set(["cash", "upi", "card"])
const normalizeMoney = (value: unknown) =>
  Math.max(0, Math.round(Number(value) || 0))
const currentIndianFiscalYear = (date = new Date()) => {
  const year = date.getUTCFullYear()
  const start = date.getUTCMonth() >= 3 ? year : year - 1
  return `${start}-${String(start + 1).slice(-2)}`
}
const calculateBillingQuote = (
  rawLines: any[],
  rawCartDiscount: unknown,
  sellerStateCode: string,
  placeOfSupplyCode: string,
  coupon?: ReturnType<typeof readRewardCoupon>,
) => {
  if (!Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 100)
    throw new Error("Add between 1 and 100 bill items.")
  const bases = rawLines.map((raw, index) => {
    const lineType = raw.lineType === "return" ? "return" : "purchase"
    const sign = lineType === "return" ? -1 : 1
    const quantity = Number(raw.quantity)
    const unitPricePaise = normalizeMoney(raw.unitPricePaise)
    const gstRateBps = Number(raw.gstRateBps)
    if (!String(raw.name ?? "").trim() || !String(raw.hsnSac ?? "").trim())
      throw new Error(`Item ${index + 1} needs a name and HSN/SAC code.`)
    if (
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      Math.round(quantity * 1000) !== quantity * 1000
    )
      throw new Error(`Item ${index + 1} has an invalid quantity.`)
    if (!validGstRates.has(gstRateBps))
      throw new Error(`Item ${index + 1} has an unsupported GST rate.`)
    const grossBeforeDiscountPaise = normalizeMoney(unitPricePaise * quantity)
    const lineDiscountPaise =
      lineType === "return"
        ? 0
        : Math.min(
            normalizeMoney(raw.lineDiscountPaise),
            grossBeforeDiscountPaise,
          )
    return {
      raw,
      lineType,
      sign,
      quantity,
      unitPricePaise,
      gstRateBps,
      grossBeforeDiscountPaise,
      lineDiscountPaise,
      netPaise: grossBeforeDiscountPaise - lineDiscountPaise,
    }
  })
  const purchaseNetTotal = bases.reduce(
    (sum, item) => sum + (item.sign > 0 ? item.netPaise : 0),
    0,
  )
  const manualDiscountPaise = Math.min(
    normalizeMoney(rawCartDiscount),
    purchaseNetTotal,
  )
  if (coupon && bases.some((item) => item.lineType === "return"))
    throw new Error("Coupons can only be used on bills without returns.")
  const couponDiscountPaise = coupon ? rewardCouponAmount(coupon, purchaseNetTotal, manualDiscountPaise) : 0
  if (coupon && couponDiscountPaise <= 0) throw new Error("There is no eligible amount left for this coupon.")
  const cartDiscountPaise = manualDiscountPaise + couponDiscountPaise
  const allocations = bases.map((item) =>
    item.sign > 0 && purchaseNetTotal
      ? Math.floor(
          (cartDiscountPaise * item.netPaise) / purchaseNetTotal,
        )
      : 0,
  )
  let remainder =
    cartDiscountPaise - allocations.reduce((sum, item) => sum + item, 0)
  bases
    .map((item, index) => ({
      index,
      fraction:
        item.sign > 0 && purchaseNetTotal
          ? (cartDiscountPaise * item.netPaise) % purchaseNetTotal
          : 0,
    }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
    .forEach(({ index }) => {
      if (remainder > 0) {
        allocations[index] += 1
        remainder -= 1
      }
    })
  const interstate = sellerStateCode !== placeOfSupplyCode
  const lines = bases.map((item, index) => {
    const discountedPaise = item.netPaise - allocations[index]
    const includesTax = item.raw.priceIncludesTax === true
    const taxablePaise = includesTax
      ? Math.round((discountedPaise * 10000) / (10000 + item.gstRateBps))
      : discountedPaise
    const taxPaise = includesTax
      ? discountedPaise - taxablePaise
      : Math.round((taxablePaise * item.gstRateBps) / 10000)
    const cgstPaise = interstate ? 0 : Math.floor(taxPaise / 2)
    const sgstPaise = interstate ? 0 : taxPaise - cgstPaise
    const igstPaise = interstate ? taxPaise : 0
    return {
      id: String(item.raw.id || crypto.randomUUID()),
      catalogItemId: item.raw.catalogItemId
        ? String(item.raw.catalogItemId)
        : undefined,
      lineType: item.lineType,
      lineNumber: index + 1,
      itemType: item.raw.itemType === "service" ? "service" : "product",
      name: String(item.raw.name).trim().slice(0, 160),
      hsnSac: String(item.raw.hsnSac).trim().slice(0, 24),
      unit: String(item.raw.unit || "unit")
        .trim()
        .slice(0, 24),
      quantity: item.quantity,
      unitPricePaise: item.unitPricePaise,
      priceIncludesTax: includesTax,
      gstRateBps: item.gstRateBps,
      grossBeforeDiscountPaise: item.grossBeforeDiscountPaise * item.sign,
      lineDiscountPaise: item.lineDiscountPaise * item.sign,
      allocatedCartDiscountPaise: allocations[index] * item.sign,
      taxablePaise: taxablePaise * item.sign,
      cgstPaise: cgstPaise * item.sign,
      sgstPaise: sgstPaise * item.sign,
      igstPaise: igstPaise * item.sign,
      totalPaise:
        (taxablePaise + cgstPaise + sgstPaise + igstPaise) * item.sign,
    }
  })
  const sum = (field: string) =>
    lines.reduce((total, line: any) => total + Number(line[field]), 0)
  return {
    lines,
    subtotalPaise: sum("grossBeforeDiscountPaise"),
    purchaseSubtotalPaise: bases.reduce(
      (total, item) =>
        total + (item.sign > 0 ? item.grossBeforeDiscountPaise : 0),
      0,
    ),
    returnSubtotalPaise: bases.reduce(
      (total, item) =>
        total + (item.sign < 0 ? item.grossBeforeDiscountPaise : 0),
      0,
    ),
    lineDiscountPaise: sum("lineDiscountPaise"),
    cartDiscountPaise,
    couponDiscountPaise,
    taxablePaise: sum("taxablePaise"),
    cgstPaise: sum("cgstPaise"),
    sgstPaise: sum("sgstPaise"),
    igstPaise: sum("igstPaise"),
    totalPaise: sum("totalPaise"),
  }
}
const reconcileRfidTransaction = async (
  card: any,
  transaction: any,
  balance: number,
) => {
  const ownerState = (await kv.get(`state:${card.ownerId}`)) ?? {}
  ownerState.customers = (ownerState.customers ?? []).map((customer: any) =>
    String(customer.id) === String(card.customerId)
      ? { ...customer, points: balance }
      : customer,
  )
  const activities = Array.isArray(ownerState.activities)
    ? ownerState.activities
    : []
  if (!activities.some((activity: any) => activity.id === transaction.id))
    ownerState.activities = [transaction, ...activities]
  await kv.set(`state:${card.ownerId}`, ownerState)
}

const getBusinessAudience = async (businessId: number) => {
  const indexed = await kv.getByPrefix(`business-member:${businessId}:`)
  const members = new Map<string, any>()
  indexed.forEach((member: any) => members.set(member.normalizedPhone, member))
  const legacy = await kv.getByPrefix("pending:")
  await Promise.all(
    legacy
      .filter(
        (membership: any) => Number(membership.business?.id) === businessId,
      )
      .map(async (membership: any) => {
        const normalizedPhone = normalizePhone(membership.phone)
        if (
          members.has(normalizedPhone) &&
          members.get(normalizedPhone)?.customerUserId
        )
          return
        const login = await resolveCustomerUser(membership.phone)
        const member = {
          businessId,
          phone: membership.phone,
          normalizedPhone,
          customerName: membership.customerName,
          customerUserId: login?.userId,
          joinedAt: membership.updatedAt ?? new Date().toISOString(),
        }
        members.set(normalizedPhone, member)
        await indexBusinessMember(
          businessId,
          { phone: membership.phone, name: membership.customerName },
          login?.userId,
        )
      }),
  )
  const audience = []
  for (const member of members.values()) {
    const userId =
      member.customerUserId ?? (await resolveCustomerUser(member.phone))?.userId
    if (!userId) continue
    const preferences = await getNotificationPreferences(userId, "customer")
    if (preferences.businessUpdates)
      audience.push({ ...member, customerUserId: userId })
  }
  return audience
}

const configuredOrigins = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)
const allowedOrigins = new Set([
  "https://www.perklyn.in",
  "https://perklyn.in",
  ...configuredOrigins,
])
const isAllowedOrigin = (origin: string) => {
  if (allowedOrigins.has(origin)) return true
  try {
    const url = new URL(origin)
    return (
      ["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.hostname.endsWith(".figma.site")
    )
  } catch {
    return false
  }
}
const requestIdentifier = (c: any) =>
  cleanText(
    c.req.header("cf-connecting-ip") ||
      c.req.header("x-real-ip") ||
      c.req.header("x-forwarded-for")?.split(",")[0] ||
      "unknown",
    80,
  )
const deviceIdentifier = (c: any) => {
  const value = cleanText(c.req.header("x-device-id"), 64).toLowerCase()
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  )
    ? value
    : ""
}

app.use(
  "/*",
  cors({
    origin: (origin) => (isAllowedOrigin(origin) ? origin : undefined),
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-Admin-Token",
      "X-Device-Id",
      "X-Worker-Operation",
      "X-Worker-Activity",
      "X-Worker-Session",
    ],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    maxAge: 600,
  }),
)
app.use("*", async (c, next) => {
  const origin = c.req.header("Origin")
  if (origin && !isAllowedOrigin(origin))
    return c.json({ error: "Origin is not allowed." }, 403)
  const contentLength = Number(c.req.header("Content-Length") || 0)
  if (!Number.isFinite(contentLength) || contentLength > 1_500_000)
    return c.json({ error: "Request body is too large." }, 413)
  if (
    c.req.method !== "OPTIONS" &&
    !(await checkRateLimit("api", requestIdentifier(c), 600, 5 * 60 * 1000))
  )
    return c.json({ error: "Too many requests. Try again shortly." }, 429)
  await next()
})
app.use("*", async (c, next) => {
  await next()
  c.header("X-Content-Type-Options", "nosniff")
  c.header("X-Frame-Options", "DENY")
  c.header("Referrer-Policy", "no-referrer")
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'",
  )
  c.header("Cross-Origin-Opener-Policy", "same-origin")
  c.header("Cross-Origin-Resource-Policy", "same-site")
  c.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
  c.header("Cache-Control", "no-store")
})
app.onError((error: any, c) => {
  c.header("Content-Type", "application/json")
  const databaseSetupMissing =
    error?.code === "PGRST202" ||
    String(error?.message ?? "").includes("perklyn_create_nfc_issue") ||
    String(error?.message ?? "").includes("perklyn_claim_nfc_issue") ||
    String(error?.message ?? "").includes("perklyn_cancel_nfc_issue") ||
    String(error?.message ?? "").includes("perklyn_activate_rfid_card") ||
    String(error?.message ?? "").includes("perklyn_rfid_points_transaction")
  if (databaseSetupMissing) {
    return c.json(
      {
        error:
          "NFC database setup is incomplete. Apply the latest Supabase migration, then redeploy the Edge Function.",
      },
      503,
    )
  }
  return c.json(
    {
      error:
        "The Perklyn server could not complete this request. Try again shortly.",
    },
    500,
  )
})

registerWorkerRoutes(app, prefix, {
  adminClient, authenticatedUser, ownedBusiness, kv, requestIdentifier, hashText, randomToken, cleanText, normalizePhone,
})
registerStorefrontRoutes(app, prefix, {
  adminClient, authenticatedUser,
  ownedBusiness: (id, user) => ownedBusiness(id, user, "website"),
  activeBusiness, checkRateLimit,
})

app.get(`${prefix}/health`, (c) => c.json({ status: "ok" }))

app.post(`${prefix}/account-deletion-request`, async (c) => {
  if (
    !(await checkRateLimit(
      "account-deletion-request",
      requestIdentifier(c),
      3,
      60 * 60 * 1000,
    ))
  )
    return c.json(
      { error: "Too many deletion requests. Try again later." },
      429,
    )
  try {
    const body = await c.req.json()
    const accountType =
      body.accountType === "business" ? "business" : "customer"
    const registeredContact = cleanText(body.registeredContact, 160)
    const note = cleanText(body.note, 1000)
    if (registeredContact.length < 3)
      return c.json(
        { error: "Enter the email or phone registered to your account." },
        400,
      )
    await sendAccountDeletionRequest({
      accountType,
      registeredContact,
      note,
    })
    return c.json({ submitted: true }, 202)
  } catch (error: any) {
    return c.json(
      {
        error:
          error?.message ??
          "The deletion request could not be submitted. Try again.",
      },
      503,
    )
  }
})

app.post(`${prefix}/admin/login`, async (c) => {
  const { phone = "", password = "" } = await c.req.json()
  const normalizedPhone = normalizePhone(String(phone))
  if (normalizedPhone.length < 10 || normalizedPhone.length > 15)
    return c.json({ error: "Enter a valid admin phone number." }, 400)
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 128
  )
    return c.json({ error: "The admin credentials are invalid." }, 401)
  if (
    !(await checkRateLimit(
      "admin-login",
      `${requestIdentifier(c)}:${normalizedPhone}`,
      8,
      15 * 60 * 1000,
    ))
  )
    return c.json(
      { error: "Too many admin login attempts. Try again later." },
      429,
    )
  const configuredPhone = normalizePhone(
    Deno.env.get("PERKLYN_ADMIN_PHONE") ?? "",
  )
  const configuredPassword = Deno.env.get("PERKLYN_ADMIN_PASSWORD") ?? ""
  if (!configuredPhone || !configuredPassword)
    return c.json(
      { error: "Admin login secrets are not configured on the server." },
      503,
    )
  if (
    !(await secureTextEqual(normalizedPhone, configuredPhone)) ||
    !(await secureTextEqual(password, configuredPassword))
  )
    return c.json(
      { error: "The admin phone number or password is incorrect." },
      401,
    )
  const token = randomToken()
  const tokenHash = await hashText(token)
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000
  await kv.set(`admin-session:${tokenHash}`, {
    phone: configuredPhone,
    createdAt: Date.now(),
    expiresAt,
  })
  return c.json({ token, expiresAt })
})

app.post(`${prefix}/admin/logout`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (session) await kv.del(`admin-session:${session.tokenHash}`)
  return c.json({ signedOut: true })
})

const loadPublicPlans = async () => {
  const tierResult = await adminClient()
    .from("subscription_tiers")
    .select("*")
    .is("archived_at", null)
    .order("sort_order")
    .order("created_at")
  if (tierResult.error) {
    if (
      tierResult.error.message?.includes("subscription_tiers") ||
      tierResult.error.code === "42P01"
    )
      return []
    throw tierResult.error
  }
  return (tierResult.data ?? []).flatMap((tier: any) => {
    const plan = readPlanSettings(tier)
    return plan ? [{ ...plan, available: [] }] : []
  })
}

app.get(`${prefix}/subscription/tiers`, async (c) => {
  return c.json({ plans: await loadPublicPlans(), tiers: [] })
})

registerPlanAdminRoutes(app, prefix, {
  adminClient, authenticatedAdmin, authenticatedUser, checkRateLimit, cleanText, kv,
  effectiveSubscriptionAccess, subscriptionResponse, businessStatus, validUuid,
})

app.get(`${prefix}/admin/businesses`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  if (!(await checkRateLimit("admin-api", session.tokenHash, 120, 60 * 1000)))
    return c.json({ error: "Too many admin requests. Try again shortly." }, 429)
  const [storedBusinesses, supportCounts] = await Promise.all([
    kv.getByPrefix("business:"), adminClient().rpc("perklyn_open_support_counts"),
  ])
  const openRequests = new Map<number, number>((supportCounts.data ?? []).map((item: any) => [Number(item.business_id), Number(item.open_count)]))
  const uniqueBusinesses = Array.from(
    new Map(
      storedBusinesses
        .filter((business: any) => Number.isFinite(Number(business?.id)))
        .map((business: any) => [Number(business.id), business]),
    ).values(),
  )
  const businesses = await Promise.all(
    uniqueBusinesses.map(async (business: any) => {
      const [status, owner] = await Promise.all([
        businessStatus(Number(business.id)),
        business._ownerId
          ? kv.get(`profile:${business._ownerId}`)
          : Promise.resolve(null),
      ])
      const subscriptionAccess = await effectiveSubscriptionAccess(Number(business.id), undefined, status)
      return {
        id: Number(business.id),
        name: String(business.name ?? "Unnamed business"),
        category: String(business.category ?? ""),
        ownerName: String(owner?.name ?? ""),
        ownerPhone: String(owner?.phone ?? ""),
        paused: Boolean(status.paused),
        billingEnabled: subscriptionAccess.entitlements.includes("billing"),
        accountsEnabled: subscriptionAccess.entitlements.includes("accounts"),
        pausedAt: status.pausedAt ?? null,
        updatedAt: status.updatedAt ?? null,
        openSupportRequests: supportCounts.error ? null : openRequests.get(Number(business.id)) ?? 0,
        subscription: subscriptionResponse(subscriptionAccess),
      }
    }),
  )
  businesses.sort((left, right) => right.id - left.id)
  return c.json({ businesses })
})

app.get(`${prefix}/admin/customers`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  if (!(await checkRateLimit("admin-api", session.tokenHash, 120, 60 * 1000)))
    return c.json({ error: "Too many admin requests. Try again shortly." }, 429)
  const now = Date.now()
  const customers = (await kv.getByPrefix("profile:"))
    .filter((profile: any) => profile?.role === "customer")
    .map((profile: any) => {
      const createdAt = String(profile.createdAt ?? "")
      const lastLoginAt = String(profile.lastLoginAt ?? "")
      const activityAt = lastLoginAt || createdAt
      const activityTime = new Date(activityAt).getTime()
      const inactiveDays = Number.isFinite(activityTime)
        ? Math.max(0, Math.floor((now - activityTime) / (24 * 60 * 60 * 1000)))
        : 0
      return {
        id: String(profile.id ?? ""),
        name: String(profile.name ?? "Unnamed customer"),
        phone: String(profile.phone ?? ""),
        email: String(profile.email ?? ""),
        createdAt: createdAt || null,
        lastLoginAt: lastLoginAt || null,
        authDeletedAt: profile.authDeletedAt ?? null,
        inactiveDays,
      }
    })
  customers.sort(
    (left: any, right: any) =>
      right.inactiveDays - left.inactiveDays ||
      String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")),
  )
  return c.json({ customers })
})

app.put(`${prefix}/admin/customers/:id/password`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  if (!(await checkRateLimit("admin-api", session.tokenHash, 120, 60 * 1000)))
    return c.json({ error: "Too many admin requests. Try again shortly." }, 429)
  const customerId = cleanText(c.req.param("id"), 80)
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      customerId,
    )
  )
    return c.json({ error: "Invalid customer ID." }, 400)
  const { password = "" } = await c.req.json()
  if (
    typeof password !== "string" ||
    password.length < 10 ||
    password.length > 128
  )
    return c.json(
      { error: "Password must contain between 10 and 128 characters." },
      400,
    )
  const profile = await kv.get(`profile:${customerId}`)
  if (!profile || profile.role !== "customer")
    return c.json({ error: "Customer account was not found." }, 404)
  if (profile.authDeletedAt)
    return c.json({ error: "This customer sign-in has been removed." }, 409)
  const { error } = await adminClient().auth.admin.updateUserById(customerId, {
    password,
  })
  if (error)
    return c.json(
      { error: error.message ?? "Unable to change the customer password." },
      400,
    )
  return c.json({ updated: true })
})

app.delete(`${prefix}/admin/customers/:id/sign-in`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  if (!(await checkRateLimit("admin-api", session.tokenHash, 120, 60 * 1000)))
    return c.json({ error: "Too many admin requests. Try again shortly." }, 429)
  const customerId = cleanText(c.req.param("id"), 80)
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      customerId,
    )
  )
    return c.json({ error: "Invalid customer ID." }, 400)
  const profile = await kv.get(`profile:${customerId}`)
  if (!profile || profile.role !== "customer")
    return c.json({ error: "Customer account was not found." }, 404)
  if (profile.authDeletedAt)
    return c.json({ error: "This customer sign-in is already removed." }, 409)

  const { error } = await adminClient().auth.admin.deleteUser(customerId, false)
  if (error && !error.message?.toLowerCase().includes("not found"))
    return c.json(
      { error: error.message ?? "Unable to remove the customer sign-in." },
      400,
    )

  const authDeletedAt = new Date().toISOString()
  await kv.set(`profile:${customerId}`, {
    ...profile,
    authDeletedAt,
    authDeletedBy: session.phone,
  })
  const normalizedPhone = normalizePhone(String(profile.phone ?? ""))
  if (normalizedPhone) {
    const loginKey = `login:customer:${normalizedPhone}`
    const login = await kv.get(loginKey)
    if (login?.userId === customerId) await kv.del(loginKey)
  }
  return c.json({ archived: true, authDeletedAt })
})

app.put(`${prefix}/admin/businesses/:id/status`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  const businessId = Number(c.req.param("id"))
  if (!Number.isSafeInteger(businessId) || businessId <= 0)
    return c.json({ error: "Invalid business ID." }, 400)
  const business = await kv.get(`business:${businessId}`)
  if (!business) return c.json({ error: "Business ID was not found." }, 404)
  const { paused } = await c.req.json()
  if (typeof paused !== "boolean")
    return c.json({ error: "Paused status must be true or false." }, 400)
  const currentStatus = await businessStatus(businessId)
  const status = {
    ...currentStatus,
    businessId,
    paused: Boolean(paused),
    pausedAt: paused ? new Date().toISOString() : null,
    updatedAt: new Date().toISOString(),
    updatedBy: session.phone,
  }
  await kv.set(`business-status:${businessId}`, status)
  return c.json({ status })
})

app.put(`${prefix}/admin/businesses/:id/billing-access`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  const businessId = Number(c.req.param("id"))
  if (!Number.isSafeInteger(businessId) || businessId <= 0)
    return c.json({ error: "Invalid business ID." }, 400)
  const business = await kv.get(`business:${businessId}`)
  if (!business) return c.json({ error: "Business ID was not found." }, 404)
  const { billingEnabled } = await c.req.json()
  if (typeof billingEnabled !== "boolean")
    return c.json({ error: "Billing access must be enabled or disabled." }, 400)
  const currentStatus = await businessStatus(businessId)
  const status = {
    ...currentStatus,
    businessId,
    billingEnabled,
    billingUpdatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    updatedBy: session.phone,
  }
  await kv.set(`business-status:${businessId}`, status)
  return c.json({ status })
})

app.put(`${prefix}/admin/businesses/:id/accounts-access`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  const businessId = Number(c.req.param("id"))
  if (!Number.isSafeInteger(businessId) || businessId <= 0)
    return c.json({ error: "Invalid business ID." }, 400)
  const business = await kv.get(`business:${businessId}`)
  if (!business) return c.json({ error: "Business ID was not found." }, 404)
  const { accountsEnabled } = await c.req.json()
  if (typeof accountsEnabled !== "boolean")
    return c.json({ error: "Accounts access must be enabled or disabled." }, 400)
  const currentStatus = await businessStatus(businessId)
  const status = {
    ...currentStatus,
    businessId,
    accountsEnabled,
    updatedAt: new Date().toISOString(),
    updatedBy: session.phone,
  }
  await kv.set(`business-status:${businessId}`, status)
  return c.json({ status })
})

app.put(
  `${prefix}/admin/businesses/:id/subscription-requirement`,
  async (c) => {
    const session = await authenticatedAdmin(c)
    if (!session) return c.json({ error: "Admin session expired." }, 401)
    const businessId = Number(c.req.param("id"))
    const business = await kv.get(`business:${businessId}`)
    if (!business?._ownerId)
      return c.json({ error: "Business owner was not found." }, 404)
    const { required } = await c.req.json()
    if (typeof required !== "boolean")
      return c.json({ error: "Subscription requirement is invalid." }, 400)
    const now = new Date()
    const row = {
      business_id: businessId,
      owner_user_id: business._ownerId,
      signup_method: required ? "admin_converted" : "code",
      payment_required: required,
      status: required ? "pending" : "exempt",
      grace_ends_at: required
        ? new Date(now.getTime() + threeDaysMs).toISOString()
        : null,
      access_override: "none",
      updated_at: now.toISOString(),
    }
    const { error } = await adminClient()
      .from("business_subscriptions")
      .upsert(row, { onConflict: "business_id" })
    if (error) throw error
    return c.json({
      subscription: subscriptionResponse(
        await effectiveSubscriptionAccess(businessId),
      ),
    })
  },
)

app.put(`${prefix}/admin/businesses/:id/subscription-override`, async (c) => {
  const session = await authenticatedAdmin(c)
  if (!session) return c.json({ error: "Admin session expired." }, 401)
  const businessId = Number(c.req.param("id"))
  const { override } = await c.req.json()
  if (!["none", "force_active", "force_restricted"].includes(override))
    return c.json({ error: "Invalid subscription override." }, 400)
  const business = await kv.get(`business:${businessId}`)
  if (!business?._ownerId)
    return c.json({ error: "Business owner was not found." }, 404)
  const existing = await subscriptionForBusiness(businessId)
  if (!existing)
    return c.json(
      { error: "Enable subscription requirement before setting an override." },
      409,
    )
  const { error } = await adminClient()
    .from("business_subscriptions")
    .update({
      access_override: override,
      updated_at: new Date().toISOString(),
    })
    .eq("business_id", businessId)
  if (error) throw error
  return c.json({
    subscription: subscriptionResponse(
      await effectiveSubscriptionAccess(businessId),
    ),
  })
})

const loadTierPrice = async (priceId: string) => {
  const { data, error } = await adminClient()
    .from("subscription_tier_prices")
    .select("*,subscription_tiers(*)")
    .eq("id", priceId)
    .is("retired_at", null)
    .single()
  const plan = readPlanSettings(data?.subscription_tiers)
  if (error || !plan || !data?.subscription_tiers?.published || data.subscription_tiers.archived_at ||
    !matchesCatalogPrice(plan, data.interval, data.currency, data.amount_paise))
    throw new Error("The selected subscription price is no longer available.")
  return data
}

const ownerSubscription = async (userId: string, businessId?: number) => {
  let query = adminClient()
    .from("business_subscriptions")
    .select(
      "*,subscription_tiers(name,description,entitlements),subscription_tier_prices(amount_paise,interval,currency)",
    )
    .eq("owner_user_id", userId)
  if (businessId) query = query.eq("business_id", businessId)
  const { data, error } = await query.order("created_at").limit(1).maybeSingle()
  if (error) throw error
  return data
}

app.get(`${prefix}/subscription/me`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.query("businessId")) || undefined
  if (businessId) {
    const business = await kv.get(`business:${businessId}`)
    if (business?._ownerId !== user.id)
      return c.json({ error: "Business was not found." }, 404)
  }
  let subscription = await ownerSubscription(user.id, businessId)
  if (!subscription) {
    const access = businessId ? await effectiveSubscriptionAccess(businessId) : resolveSubscriptionAccess(null)
    return c.json({ subscription: subscriptionResponse(access) })
  }
  if (businessId && subscription.dodo_subscription_id && subscription.dodo_mode === dodoMode() &&
    (Date.parse(subscription.current_period_end ?? "") <= Date.now() ||
      ["past_due", "halted"].includes(subscription.status)) &&
    await checkRateLimit("dodo-renewal-refresh", user.id, 4, 60_000)) {
    try {
      const checkedAt = new Date().toISOString()
      const remote = await dodoRequest(`/subscriptions/${encodeURIComponent(subscription.dodo_subscription_id)}`)
      if (remote.subscription_id === subscription.dodo_subscription_id) {
        await dodoSubscriptions(adminClient).apply(remote, checkedAt)
        subscription = await ownerSubscription(user.id, businessId) ?? subscription
      }
    } catch {
      // The verified paid-through date and grace period still govern local access.
    }
  }
  const access = businessId
    ? await effectiveSubscriptionAccess(businessId)
    : {
        active: !subscription.payment_required,
        exempt: !subscription.payment_required,
        reason: "",
        subscription,
        entitlements: subscription.payment_required
          ? safeEntitlements(subscription.subscription_tiers?.entitlements)
          : allSubscriptionCapabilities,
      }
  return c.json({
    subscription: {
      ...subscriptionResponse(access),
      tierId: subscription.tier_id,
      tierPriceId: subscription.tier_price_id,
      amountPaise: Number(
        subscription.subscription_tier_prices?.amount_paise ?? 0,
      ),
      currency: subscription.subscription_tier_prices?.currency ?? "INR",
      description: subscription.subscription_tiers?.description ?? "",
    },
  })
})

registerDodoRoutes(app, prefix, {
  adminClient, authenticatedUser, authenticatedAdmin, kv, ownerSubscription,
  effectiveSubscriptionAccess, subscriptionResponse, checkRateLimit, deviceIdentifier,
  normalizePhone, requestIdentifier, cleanText, validUuid, hashText, randomToken,
  loadTierPrice, background, sendWelcomeEmail, legacyCheckout: false,
})
registerCashfreeRoutes(app, prefix, {
  adminClient, authenticatedUser, authenticatedAdmin, kv, ownerSubscription, checkRateLimit, deviceIdentifier,
  requestIdentifier, hashText, background, sendWelcomeEmail,
})

app.post(`${prefix}/signup/email-code`, async (c) => {
  try {
    const body = await c.req.json()
    const identity = signupOtpIdentity(body.role, body.phone, body.email, deviceIdentifier(c))
    if (!(await checkRateLimit("signup-code-ip", requestIdentifier(c), 25, 3600_000)) ||
        !(await checkRateLimit("signup-code-device", identity.device, 12, 3600_000)))
      return c.json({ error: "Too many email code requests. Try again later." }, 429)
    return c.json(await sendSignupOtp(adminClient(), identity))
  } catch (error) {
    if (error instanceof SignupOtpError) return c.json({ error: error.message }, error.status)
    return c.json({ error: "Unable to send a signup email code." }, 503)
  }
})

app.post(`${prefix}/signup`, async (c) => {
  try {
    const body = await c.req.json()
    const {
      role,
      name,
      businessName = "",
      phone,
      email,
      password,
      authorizationCode = "",
    } = body
    const cleanRole = cleanText(role, 16)
    const cleanName = cleanText(name, 120)
    const cleanBusinessName = cleanText(businessName, 160)
    const normalizedPhone = normalizePhone(String(phone))
    if (
      !["customer", "business"].includes(cleanRole) ||
      !cleanName ||
      normalizedPhone.length < 10 ||
      normalizedPhone.length > 15 ||
      !email ||
      typeof password !== "string"
    )
      return c.json({ error: "Missing required account information." }, 400)
    const normalizedEmail = String(email).trim().toLowerCase()
    if (
      normalizedEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)
    )
      return c.json({ error: "Enter a valid recovery email address." }, 400)
    const deviceId = deviceIdentifier(c)
    if (!deviceId)
      return c.json(
        {
          error:
            "This device could not be verified. Refresh the app and try again.",
        },
        400,
      )
    const deviceSignupKey = `signup-device:${await hashText(deviceId)}`
    const storedDeviceSignups = await kv.get(deviceSignupKey)
    const deviceAccountIds = Array.from(
      new Set(
        (Array.isArray(storedDeviceSignups?.accountIds)
          ? storedDeviceSignups.accountIds
          : []
        )
          .map((value: unknown) => cleanText(value, 80))
          .filter(Boolean),
      ),
    )
    if (deviceAccountIds.length >= 5)
      return c.json(
        {
          error:
            "This device has reached the limit of 5 new accounts. Sign in to an existing account.",
        },
        429,
      )
    if (await kv.get(`login:${cleanRole}:${normalizedPhone}`))
      return c.json(
        { error: "An account already exists for this phone number." },
        409,
      )
    if (password.length < 10 || password.length > 128)
      return c.json(
        { error: "Password must contain between 10 and 128 characters." },
        400,
      )
    if (cleanRole === "business") {
      if (!(await checkRateLimit("signup-business-auth", requestIdentifier(c), 20, 15 * 60_000)))
        return c.json({ error: "Too many business signup attempts. Try again later." }, 429)
      const configuredCode = Deno.env.get("BUSINESS_AUTH_CODE")
      if (
        !configuredCode ||
        typeof authorizationCode !== "string" ||
        authorizationCode.length > 128 ||
        !(await secureTextEqual(authorizationCode, configuredCode))
      )
        return c.json(
          { error: "The business authorization code is invalid." },
          403,
        )
    }
    await requireSignupOtp(adminClient(),
      signupOtpIdentity(cleanRole, normalizedPhone, normalizedEmail, deviceId),
      body.emailChallengeId, body.emailCode)
    if (!(await checkRateLimit("signup", `${cleanRole}:${normalizedPhone}`, 5, 3600_000)))
      return c.json({ error: "Too many signup attempts for this phone number. Try again later." }, 429)
    const { data, error } = await adminClient().auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
      user_metadata: {
        role: cleanRole,
        name: cleanName,
        phone: normalizedPhone,
        email: normalizedEmail,
        businessName: cleanBusinessName,
      },
    })
    if (error) {
      const duplicate = error.message.toLowerCase().includes("already")
      return c.json(
        {
          error: duplicate
            ? "An account already exists for this email address."
            : error.message,
        },
        duplicate ? 409 : 400,
      )
    }
    const profile = {
      id: data.user.id,
      role: cleanRole,
      name: cleanName,
      phone: normalizedPhone,
      email: normalizedEmail,
      businessName: cleanBusinessName,
      createdAt: new Date().toISOString(),
    }
    await kv.mset(
      [
        `profile:${data.user.id}`,
        `login:${cleanRole}:${normalizedPhone}`,
        deviceSignupKey,
      ],
      [
        profile,
        { email: normalizedEmail, userId: data.user.id },
        {
          accountIds: [...deviceAccountIds, data.user.id],
          count: deviceAccountIds.length + 1,
          updatedAt: new Date().toISOString(),
        },
      ],
    )
    if (cleanRole === "business") {
      const { error: subscriptionError } = await adminClient()
        .from("business_subscriptions")
        .insert({
          owner_user_id: data.user.id,
          signup_method: "code",
          payment_required: false,
          status: "exempt",
        })
      if (subscriptionError)
        console.error(
          "Unable to record code-created business exemption.",
          subscriptionError.message,
        )
    }
    background(
      sendWelcomeEmail({
        userId: data.user.id,
        name: cleanName,
        email: normalizedEmail,
        role: cleanRole,
      }),
    )
    return c.json({ profile })
  } catch (error) {
    if (error instanceof SignupOtpError) return c.json({ error: error.message }, error.status)
    return c.json({ error: "Unable to create the account." }, 500)
  }
})

app.post(`${prefix}/login`, async (c) => {
  const {
    role = "",
    phone: suppliedPhone = "",
    password = "",
  } = await c.req.json()
  const phone = normalizePhone(suppliedPhone)
  if (!["customer", "business"].includes(role) || !phone)
    return c.json({ error: "Role and phone number are required." }, 400)
  if (!password) return c.json({ error: "Password is required." }, 400)
  if (!(await checkRateLimit("login", `${role}:${phone}`, 20, 15 * 60 * 1000)))
    return c.json({ error: "Too many login attempts. Try again later." }, 429)
  const login = await kv.get(`login:${role}:${phone}`)
  let { data, error } = await adminClient().auth.signInWithPassword({
    email: login?.email ?? legacyAccountEmail(phone, role),
    password,
  })
  if (error && !login) {
    const legacyResult = await adminClient().auth.signInWithPassword({
      email: `phone_${phone}@loyaltyhub.local`,
      password,
    })
    data = legacyResult.data
    error = legacyResult.error
  }
  if (error || !data.session)
    return c.json({ error: "The phone number or password is incorrect." }, 401)
  if (role === "customer" && data.user) {
    const storedProfile = await kv.get(`profile:${data.user.id}`)
    const actualRole =
      storedProfile?.role ?? data.user.user_metadata?.role ?? role
    if (actualRole === "customer") {
      const customerProfile = {
        ...(data.user.user_metadata ?? {}),
        ...(storedProfile ?? {}),
        id: data.user.id,
        role: "customer",
        createdAt:
          storedProfile?.createdAt ??
          data.user.user_metadata?.createdAt ??
          data.user.created_at,
        lastLoginAt: new Date().toISOString(),
      }
      await kv.set(`profile:${data.user.id}`, customerProfile)
    }
  }
  if (!login && data.user) {
    await kv.set(`login:${role}:${phone}`, {
      email: data.user.email,
      userId: data.user.id,
    })
    if (role === "customer") {
      const memberships = await kv.getByPrefix(`pending:${phone}:`)
      await Promise.all(
        memberships.map((membership: any) =>
          indexBusinessMember(
            Number(membership.business?.id),
            { phone: suppliedPhone, name: membership.customerName },
            data.user.id,
          ),
        ),
      )
    }
  }
  if (role === "business" && data.user) {
    const state = await kv.get(`state:${data.user.id}`)
    const businesses = Array.isArray(state?.businesses) ? state.businesses : []
    if (businesses.length > 0) {
      const access = await partitionBusinessAccess(businesses)
      if (access.active.length === 0 &&
        !access.restricted.some((business) => business.subscription.cashfreeSandbox && business.subscription.accessOverride !== "force_restricted"))
        return c.json(
          {
            error: `Business ID ${access.paused.map((business: any) => business.id).join(", ")} is paused. Please contact Perklyn support.`,
          },
          403,
        )
    }
  }
  return c.json({
    accessToken: data.session.access_token,
    refreshToken: data.session.refresh_token,
  })
})

app.get(`${prefix}/push/config`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY")
  return c.json({
    publicKey: publicKey ?? "",
    supported: Boolean(publicKey && Deno.env.get("VAPID_PRIVATE_KEY")),
  })
})

app.post(`${prefix}/push/subscriptions`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  if (!(await checkRateLimit("push-subscription", user.id, 20, 60 * 60 * 1000)))
    return c.json(
      { error: "Too many subscription changes. Try again later." },
      429,
    )
  const { subscription, userAgent = "" } = await c.req.json()
  const endpoint = String(subscription?.endpoint ?? "")
  const p256dh = String(subscription?.keys?.p256dh ?? "")
  const auth = String(subscription?.keys?.auth ?? "")
  if (
    !endpoint.startsWith("https://") ||
    endpoint.length > 4096 ||
    !p256dh ||
    p256dh.length > 512 ||
    !auth ||
    auth.length > 256
  )
    return c.json({ error: "Invalid push subscription." }, 400)
  const id = await hashText(endpoint)
  await kv.set(`push-subscription:${user.id}:${id}`, {
    id,
    userId: user.id,
    endpoint,
    keys: { p256dh, auth },
    userAgent: String(userAgent).slice(0, 300),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  const profile =
    (await kv.get(`profile:${user.id}`)) ?? user.user_metadata ?? {}
  const preferences = await getNotificationPreferences(user.id, profile.role)
  await kv.set(`notification-preferences:${user.id}`, {
    ...preferences,
    pushEnabled: true,
    updatedAt: new Date().toISOString(),
  })
  return c.json({ subscribed: true })
})

app.delete(`${prefix}/push/subscriptions`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const { endpoint = "" } = await c.req.json()
  if (!endpoint)
    return c.json({ error: "Subscription endpoint is required." }, 400)
  await kv.del(
    `push-subscription:${user.id}:${await hashText(String(endpoint))}`,
  )
  const remaining = await kv.getByPrefix(`push-subscription:${user.id}:`)
  if (remaining.length === 0) {
    const profile =
      (await kv.get(`profile:${user.id}`)) ?? user.user_metadata ?? {}
    const preferences = await getNotificationPreferences(user.id, profile.role)
    await kv.set(`notification-preferences:${user.id}`, {
      ...preferences,
      pushEnabled: false,
      updatedAt: new Date().toISOString(),
    })
  }
  return c.json({ subscribed: remaining.length > 0 })
})

app.get(`${prefix}/notification-preferences`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile =
    (await kv.get(`profile:${user.id}`)) ?? user.user_metadata ?? {}
  return c.json({
    preferences: await getNotificationPreferences(user.id, profile.role),
  })
})

app.put(`${prefix}/notification-preferences`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile =
    (await kv.get(`profile:${user.id}`)) ?? user.user_metadata ?? {}
  const current = await getNotificationPreferences(user.id, profile.role)
  const body = await c.req.json()
  const next: any = { ...current }
  for (const field of [
    "pushEnabled",
    "loyaltyActivity",
    "businessUpdates",
    "businessOperations",
  ]) {
    if (typeof body[field] === "boolean") next[field] = body[field]
  }
  next.updatedAt = new Date().toISOString()
  await kv.set(`notification-preferences:${user.id}`, next)
  return c.json({ preferences: next })
})

app.get(`${prefix}/notifications`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const limit = Math.min(50, Math.max(1, Number(c.req.query("limit") ?? 30)))
  const all = await kv.getByPrefix(`notification:${user.id}:`)
  const sorted = all.sort((a: any, b: any) =>
    String(b.createdAt).localeCompare(String(a.createdAt)),
  )
  const notifications = sorted
    .slice(0, limit)
    .map(({ _key, userId, ...notification }: any) => notification)
  return c.json({
    notifications,
    unreadCount: sorted.filter((item: any) => !item.readAt).length,
  })
})

app.post(`${prefix}/notifications/:id/read`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const id = c.req.param("id")
  const all = await kv.getByPrefix(`notification:${user.id}:`)
  const notification = all.find((item: any) => item.id === id)
  if (!notification?._key)
    return c.json({ error: "Notification not found." }, 404)
  notification.readAt = notification.readAt ?? new Date().toISOString()
  await kv.set(notification._key, notification)
  const { _key, userId, ...safeNotification } = notification
  return c.json({ notification: safeNotification })
})

app.post(`${prefix}/notifications/read-all`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const all = await kv.getByPrefix(`notification:${user.id}:`)
  const unread = all.filter((item: any) => !item.readAt && item._key)
  if (unread.length > 0)
    await kv.mset(
      unread.map((item: any) => item._key),
      unread.map((item: any) => ({
        ...item,
        readAt: new Date().toISOString(),
      })),
    )
  return c.json({ updated: unread.length })
})

app.get(`${prefix}/business/:id/notification-audience`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.param("id"))
  if (!(await ownedBusiness(businessId, user.id, "broadcast")))
    return c.json({ error: "You do not own this business." }, 403)
  const audience = await getBusinessAudience(businessId)
  return c.json({ eligibleRecipients: audience.length })
})

app.get(`${prefix}/business/:id/campaigns`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.param("id"))
  if (!(await ownedBusiness(businessId, user.id, "broadcast")))
    return c.json({ error: "You do not own this business." }, 403)
  const campaigns = await kv.getByPrefix(`notification-campaign:${businessId}:`)
  return c.json({
    campaigns: campaigns
      .sort((a: any, b: any) =>
        String(b.createdAt).localeCompare(String(a.createdAt)),
      )
      .slice(0, 10),
  })
})

app.post(`${prefix}/business/:id/broadcast`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.param("id"))
  const business = await ownedBusiness(businessId, user.id, "broadcast")
  if (!business) return c.json({ error: "You do not own this business." }, 403)
  if (!(await checkRateLimit("broadcast-submit", user.id, 10, 60 * 60 * 1000)))
    return c.json(
      { error: "Too many notification requests. Try again later." },
      429,
    )
  const body = await c.req.json()
  const title = String(body.title ?? "").trim()
  const message = String(body.body ?? "").trim()
  if (!title || !message)
    return c.json({ error: "A title and message are required." }, 400)
  if (title.length > 60 || message.length > 180)
    return c.json(
      {
        error:
          "Keep the title under 60 characters and the message under 180 characters.",
      },
      400,
    )
  const campaigns = await kv.getByPrefix(`notification-campaign:${businessId}:`)
  const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000
  const recent = campaigns.filter(
    (campaign: any) => new Date(campaign.createdAt).getTime() >= oneDayAgo,
  )
  if (recent.length >= 3)
    return c.json(
      {
        error:
          "This business has reached its limit of 3 notifications in 24 hours.",
      },
      429,
    )
  if (
    campaigns.some(
      (campaign: any) =>
        campaign.title === title &&
        campaign.body === message &&
        Date.now() - new Date(campaign.createdAt).getTime() < 60_000,
    )
  )
    return c.json({ error: "This notification was already submitted." }, 409)
  const audience = await getBusinessAudience(businessId)
  if (audience.length === 0)
    return c.json(
      { error: "There are no opted-in members to notify yet." },
      400,
    )
  const id = crypto.randomUUID()
  const createdAt = new Date().toISOString()
  const campaignKey = `notification-campaign:${businessId}:${Date.now()}:${id}`
  const campaign = {
    id,
    businessId,
    ownerId: user.id,
    title,
    body: message,
    status: "queued",
    eligibleRecipients: audience.length,
    inboxCreated: 0,
    pushesAttempted: 0,
    pushesDelivered: 0,
    invalidSubscriptionsRemoved: 0,
    createdAt,
  }
  await kv.set(campaignKey, campaign)
  background(
    (async () => {
      const totals = {
        inboxCreated: 0,
        pushesAttempted: 0,
        pushesDelivered: 0,
        invalidSubscriptionsRemoved: 0,
      }
      await kv.set(campaignKey, { ...campaign, status: "sending" })
      for (const member of audience) {
        const result = await dispatchNotification(
          member.customerUserId,
          "customer",
          {
            type: "business_broadcast",
            category: "businessUpdates",
            title,
            body: message,
            businessId,
            businessName: business.name,
          },
        )
        if (!result) continue
        totals.inboxCreated += 1
        totals.pushesAttempted += result.delivery.attempted
        totals.pushesDelivered += result.delivery.delivered
        totals.invalidSubscriptionsRemoved += result.delivery.removed
      }
      await kv.set(campaignKey, {
        ...campaign,
        ...totals,
        status:
          totals.inboxCreated === audience.length ? "complete" : "partial",
        completedAt: new Date().toISOString(),
      })
    })(),
  )
  return c.json(
    { campaignId: id, eligibleRecipients: audience.length, status: "queued" },
    202,
  )
})

const deliveryRefundAudit = (businessId: number) => kv.getByPrefix(`audit:${businessId}:delivery-refund:`)
const mergeDeliveryRefundAudit = (activities: any[], refunds: any[]) =>
  [...activities, ...refunds.filter((refund) => !activities.some((activity) => activity.id === refund.id))]
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))

app.get(`${prefix}/me`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const [profile, state] = await Promise.all([
    kv.get(`profile:${user.id}`),
    kv.get(`state:${user.id}`),
  ])
  const resolvedProfile = profile ?? user.user_metadata
  let visibleState = state ?? null
  if (
    resolvedProfile?.role === "business" &&
    Array.isArray(state?.businesses) &&
    state.businesses.length > 0
  ) {
    const access = await partitionBusinessAccess(state.businesses)
    if (access.active.length === 0 && access.restricted.length === 0)
      return c.json(
        {
          error: `Business ID ${access.paused.map((business: any) => business.id).join(", ")} is paused. Please contact Perklyn support.`,
        },
        403,
      )
    visibleState = {
      ...state,
      businesses: [
        ...access.active,
        ...access.restricted.map((business: any) => ({
          ...business,
          subscriptionRestricted: true,
        })),
      ],
    }
    // A stale dashboard snapshot can replace the activity cache, not the refund audit or wallet.
    const currentBusinessId = Number(visibleState.businesses[0]?.id)
    if (Number.isSafeInteger(currentBusinessId) && currentBusinessId > 0 &&
        (await kv.get(`business:${currentBusinessId}`))?._ownerId === user.id) {
      const refunds = await deliveryRefundAudit(currentBusinessId)
      if (refunds.length) {
        const refundedPhones = new Set(refunds.map((item: any) => normalizePhone(String(item.phone ?? ""))))
        const affected = (state.customers ?? []).filter((item: any) => refundedPhones.has(normalizePhone(String(item.phone ?? ""))))
        const balances = new Map<string, number>()
        if (affected.length) {
          const rows = await kv.mget(affected.map((item: any) => `pending:${normalizePhone(String(item.phone ?? ""))}:${currentBusinessId}`))
          for (const row of rows)
            if (row.ownerId === user.id) balances.set(normalizePhone(String(row.phone ?? "")), Number(row.points ?? 0))
        }
        visibleState.customers = (state.customers ?? []).map((item: any) => {
          const balance = balances.get(normalizePhone(String(item.phone ?? "")))
          return balance === undefined ? item : { ...item, points: balance }
        })
        visibleState.activities = mergeDeliveryRefundAudit(state.activities ?? [], refunds)
      }
    }
  }
  return c.json({ profile: resolvedProfile, state: visibleState })
})

app.put(`${prefix}/state`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const rawState = await c.req.json()
  if (JSON.stringify(rawState).length > 1_000_000)
    return c.json({ error: "Account state is too large." }, 413)
  let state: any
  try {
    state = sanitizeStateValue(rawState)
  } catch (error) {
    return c.json(
      {
        error:
          error instanceof Error ? error.message : "Account data is invalid.",
      },
      400,
    )
  }
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role === "business" && Array.isArray(state.businesses)) {
    const normalized = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(normalized)
      if (value && typeof value === "object") return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, normalized(entry)]),
      )
      return value
    }
    const different = (left: unknown, right: unknown) => JSON.stringify(normalized(left)) !== JSON.stringify(normalized(right))
    if (state.businesses.length < 1 || state.businesses.length > 10)
      return c.json(
        { error: "A business account must contain 1 to 10 businesses." },
        400,
      )
    for (const business of state.businesses) {
      const businessId = Number(business?.id)
      if (!Number.isSafeInteger(businessId) || businessId <= 0)
        return c.json({ error: "Business data contains an invalid ID." }, 400)
      if (Array.isArray(business.rewards)) {
        try {
          for (const reward of business.rewards) {
            if (readRewardCoupon(reward?.coupon)) reward.deliveryEnabled = false
          }
        } catch {
          return c.json({ error: "Enter a valid coupon discount." }, 400)
        }
      }
      const existing = await kv.get(`business:${businessId}`)
      if (existing && existing._ownerId !== user.id)
        return c.json(
          { error: "A business ID is already owned by another account." },
          403,
        )
      if (existing) {
        const { entitlements } = await effectiveSubscriptionAccess(businessId)
        if ((!entitlements.includes("rewards") && different(existing.rewards ?? [], business.rewards ?? [])) ||
            (!entitlements.includes("card") && ["name", "color", "logo"].some((key) => different(existing[key] ?? "", business[key] ?? ""))))
          return c.json({ error: "The current subscription does not include editing these loyalty settings." }, 403)
      }
    }
    const access = await partitionBusinessAccess(state.businesses)
    if (access.paused.length > 0)
      return c.json(
        {
          error: `Business ID ${access.paused.map((business: any) => business.id).join(", ")} is paused. Please contact Perklyn support.`,
        },
        403,
      )
    if (access.restricted.length > 0)
      return c.json(
        {
          error:
            "Subscription payment is required before business changes can be saved.",
        },
        402,
      )
    await Promise.all(
      state.businesses.map(async (business: any) => {
        const businessId = Number(business.id)
        const [existing, status] = await Promise.all([
          kv.get(`business:${businessId}`),
          kv.get(`business-status:${businessId}`),
        ])
        if (!existing && !status)
          await kv.set(`business-status:${businessId}`, {
            businessId,
            paused: false,
            billingEnabled: profile.dodoFreeSignup === true,
            accountsEnabled: profile.dodoFreeSignup === true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            updatedBy: "new-business-default",
          })
      }),
    )
  }
  await kv.set(`state:${user.id}`, state)
  if (profile?.role === "business" && Array.isArray(state.businesses)) {
    await Promise.all(
      state.businesses.map((business: any) =>
        kv.set(`business:${business.id}`, { ...business, _ownerId: user.id }),
      ),
    )
    const firstBusinessId = Number(state.businesses[0]?.id)
    if (Number.isSafeInteger(firstBusinessId) && firstBusinessId > 0)
      await adminClient()
        .from("business_subscriptions")
        .update({
          business_id: firstBusinessId,
          updated_at: new Date().toISOString(),
        })
        .eq("owner_user_id", user.id)
        .is("business_id", null)
  }
  return c.json({ saved: true })
})

const writeMembership = async (key: string, value: any, expected: any, keepBalance: boolean) => {
  const { data, error } = await adminClient().rpc("perklyn_write_membership", {
    p_key: key, p_value: value, p_expected: expected ?? null, p_keep_balance: keepBalance,
  })
  if (error) throw new Error("Unable to save the loyalty membership.")
  return data === true
}

const saveWorkerCustomer = async (business: any, ownerId: string, name: string, phone: string) => {
  const customer = { id: Date.now(), name, phone, points: 0, reward: "Welcome reward", joined: "Recently" }
  const { data, error } = await adminClient().rpc("perklyn_worker_save_member", {
    p_owner: ownerId, p_business: Number(business.id), p_phone: normalizePhone(phone), p_customer: customer,
    p_membership: { business, ownerId, customerName: name, phone, points: 0, reward: customer.reward, updatedAt: new Date().toISOString() },
    p_expected: null, p_activity: null,
  })
  if (error) throw error
  if (!data?.ok) return null
  const login = await resolveCustomerUser(data.customer.phone)
  await indexBusinessMember(Number(business.id), { phone: data.customer.phone, name: data.customer.name }, login?.userId)
  if (data.created && login) background(dispatchNotification(login.userId, "customer", {
    type: "member_joined", category: "loyaltyActivity", title: `Added to ${business.name}`,
    body: `${business.name} added you to their loyalty program.`, businessId: Number(business.id), businessName: business.name,
  }))
  return { customer: { ...data.customer, maskedPhone: maskPhone(data.customer.phone) }, created: Boolean(data.created) }
}

app.post(`${prefix}/business/customers`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const profile = await kv.get(`profile:${businessOwnerId}`)
  if (profile?.role !== "business")
    return c.json({ error: "Only businesses can add customers." }, 403)
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const name = cleanText(body.name, 120)
  const phone = String(body.phone ?? "").trim()
  const normalizedPhone = normalizePhone(phone)
  if (!name) return c.json({ error: "Customer name is required." }, 400)
  if (normalizedPhone.length < 7 || normalizedPhone.length > 15)
    return c.json({ error: "Enter a valid customer phone number." }, 400)
  const business = await ownedBusiness(
    businessId,
    businessOwnerId,
    "loyalty",
  )
  if (!business) return c.json({ error: "You do not own this business." }, 403)
  if (actor.actorType === "worker") {
    const result = await saveWorkerCustomer(business, businessOwnerId, name, phone)
    return result ? c.json(result, result.created ? 201 : 200) : c.json({ error: "Unable to add this customer." }, 409)
  }
  const state = (await kv.get(`state:${businessOwnerId}`)) ?? {}
  const customers = Array.isArray(state.customers) ? state.customers : []
  const existing = customers.find(
    (customer: any) => normalizePhone(customer.phone) === normalizedPhone,
  )
  if (existing)
    return c.json(
      { error: "A customer with this phone number already exists." },
      409,
    )
  const customer = {
    id: Date.now(),
    name,
    phone,
    points: 0,
    reward: "Welcome reward",
    joined: "Just now",
  }
  const membershipKey = `pending:${normalizedPhone}:${businessId}`
  const existingMembership = await kv.get(membershipKey)
  if (existingMembership && existingMembership.ownerId !== businessOwnerId)
    return c.json(
      {
        error: "This customer is already connected to another business owner.",
      },
      409,
    )
  const updatedAt = new Date().toISOString()
  const savedMembership = await writeMembership(membershipKey, {
      business,
      ownerId: businessOwnerId,
      customerName: customer.name,
      phone: customer.phone,
      points: existingMembership?.points ?? 0,
      reward: customer.reward,
      updatedAt,
    }, null, true)
  if (!savedMembership) return c.json({ error: "This customer is connected to another owner." }, 409)
  await kv.set(`state:${businessOwnerId}`, { ...state, customers: [customer, ...customers] })
  const customerLogin = await resolveCustomerUser(customer.phone)
  await indexBusinessMember(
    businessId,
    { phone: customer.phone, name: customer.name },
    customerLogin?.userId,
  )
  return c.json({ customer }, 201)
})

app.post(`${prefix}/pending-membership`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role !== "business")
    return c.json({ error: "Only businesses can add customers." }, 403)
  const { customer, business } = await c.req.json()
  if (!customer?.phone || !business?.id)
    return c.json({ error: "Customer phone and business are required." }, 400)
  const storedBusiness = await ownedBusiness(
    Number(business.id),
    user.id,
    "loyalty",
  )
  if (!storedBusiness)
    return c.json({ error: "You do not own this business." }, 403)
  const membershipKey = `pending:${normalizePhone(customer.phone)}:${business.id}`
  const existingMembership = await kv.get(membershipKey)
  if (existingMembership && existingMembership.ownerId !== user.id)
    return c.json(
      {
        error: "This customer is already connected to another business owner.",
      },
      409,
    )
  const savedMembership = await writeMembership(membershipKey, {
    business: storedBusiness,
    ownerId: user.id,
    customerName: customer.name,
    phone: customer.phone,
    points: existingMembership?.points ?? customer.points ?? 0,
    reward: customer.reward ?? "Welcome reward",
    updatedAt: new Date().toISOString(),
  }, null, true)
  if (!savedMembership) return c.json({ error: "This customer is connected to another owner." }, 409)
  const customerLogin = await resolveCustomerUser(customer.phone)
  await indexBusinessMember(
    Number(business.id),
    { phone: customer.phone, name: customer.name },
    customerLogin?.userId,
  )
  return c.json({ saved: true })
})

app.post(`${prefix}/adjust-points`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const profile = await kv.get(`profile:${businessOwnerId}`)
  if (profile?.role !== "business")
    return c.json({ error: "Only businesses can adjust points." }, 403)
  if (!(await checkRateLimit("points", businessOwnerId, 120, 60 * 1000)))
    return c.json(
      { error: "Too many point updates. Wait a moment and try again." },
      429,
    )
  const {
    businessId,
    phone,
    customerId,
    customerName = "",
    customerReward = "",
    delta,
  } = await c.req.json()
  const amount = Number(delta)
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1_000_000)
    return c.json({ error: "Enter a valid point amount." }, 400)
  const normalizedPhone = normalizePhone(String(phone))
  if (normalizedPhone.length < 7 || normalizedPhone.length > 15)
    return c.json({ error: "Enter a valid customer phone number." }, 400)
  const numericBusinessId = Number(businessId)
  const business = await ownedBusiness(
    numericBusinessId,
    businessOwnerId,
    "points",
  )
  if (!business) return c.json({ error: "You do not own this business." }, 403)
  const membershipKey = `pending:${normalizedPhone}:${numericBusinessId}`
  const ownerState = (await kv.get(`state:${businessOwnerId}`)) ?? {}
  const storedCustomer = (ownerState.customers ?? []).find(
    (customer: any) => normalizePhone(customer.phone) === normalizedPhone,
  )
  const customerLogin = await resolveCustomerUser(String(phone))
  let membership = await kv.get(membershipKey)
  const expectedMembership = membership
  if (actor.actorType === "worker" && !membership)
    return c.json({ error: "Add this customer to the business before issuing points." }, 404)
  if (membership && membership.ownerId !== businessOwnerId)
    return c.json(
      { error: "This customer is not connected to your business." },
      403,
    )
  if (!membership) {
    membership = {
      business,
      ownerId: businessOwnerId,
      customerName:
        cleanText(customerName, 120) ||
        cleanText(storedCustomer?.name, 120) ||
        "Perklyn member",
      phone: String(phone).trim(),
      points: 0,
      reward:
        cleanText(customerReward, 160) ||
        cleanText(storedCustomer?.reward, 160) ||
        "Welcome reward",
      updatedAt: new Date().toISOString(),
    }
    await indexBusinessMember(
      numericBusinessId,
      { phone: membership.phone, name: membership.customerName },
      customerLogin?.userId,
    )
  }
  const currentBalance = Math.max(0, Number(membership.points ?? 0))
  if (amount < 0 && Math.abs(amount) > currentBalance)
    return c.json(
      {
        error: `You can reduce up to ${currentBalance.toLocaleString()} points.`,
      },
      400,
    )
  const balance = currentBalance + amount
  membership = { ...membership, points: balance, updatedAt: new Date().toISOString() }
  const transaction = {
    id: crypto.randomUUID(),
    businessId: numericBusinessId,
    customerName: membership.customerName,
    phone: membership.phone,
    type: amount > 0 ? "issued" : "adjusted",
    source: "manual",
    points: Math.abs(amount),
    delta: amount,
    description:
      amount > 0 ? "Points issued by business" : "Manual point adjustment",
    occurredAt: new Date().toISOString(),
  }
  let updatedCustomer = storedCustomer
    ? { ...storedCustomer, points: balance }
    : {
        id:
          actor.actorType === "owner" && Number.isSafeInteger(Number(customerId)) && Number(customerId) > 0
            ? Number(customerId)
            : Date.now(),
        name: membership.customerName,
        phone: membership.phone,
        points: balance,
        reward: membership.reward,
        joined: "Recently",
      }
  if (actor.actorType === "worker") {
    const { data, error } = await adminClient().rpc("perklyn_worker_save_member", {
      p_owner: businessOwnerId, p_business: numericBusinessId, p_phone: normalizedPhone, p_customer: updatedCustomer,
      p_membership: membership, p_expected: expectedMembership, p_activity: transaction,
    })
    if (error) throw error
    if (!data?.ok) return c.json({ error: "The customer’s balance changed. Try the adjustment again." }, 409)
    updatedCustomer = data.customer
  } else {
    if (!(await writeMembership(membershipKey, membership, expectedMembership, false)))
      return c.json({ error: "The customer’s balance changed. Try the adjustment again." }, 409)
    await kv.set(`audit:${numericBusinessId}:${Date.now()}:${transaction.id}`, transaction)
    ownerState.customers = storedCustomer
      ? (ownerState.customers ?? []).map((customer: any) =>
          normalizePhone(customer.phone) === normalizedPhone ? updatedCustomer : customer)
      : [updatedCustomer, ...(ownerState.customers ?? [])]
    ownerState.activities = [transaction, ...(ownerState.activities ?? [])]
    await kv.set(`state:${businessOwnerId}`, ownerState)
  }
  if (customerLogin) {
    background(
      dispatchNotification(customerLogin.userId, "customer", {
        type: "points_changed",
        category: "loyaltyActivity",
        title:
          amount > 0
            ? `Points added at ${business.name}`
            : `Points updated at ${business.name}`,
        body: `${Math.abs(amount).toLocaleString()} points ${
          amount > 0 ? "added" : "deducted"
        }. New balance: ${balance.toLocaleString()} points.`,
        businessId: numericBusinessId,
        businessName: business.name,
        data: { balance, delta: amount },
      }),
    )
  }
  return actor.actorType === "worker" ? c.json({ balance }) : c.json({ balance, transaction, customer: updatedCustomer })
})

app.get(`${prefix}/pending-memberships`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (!profile?.phone) return c.json({ memberships: [] })
  const memberships = await kv.getByPrefix(
    `pending:${normalizePhone(profile.phone)}:`,
  )
  const hydrated = await Promise.all(
    memberships.map(async (membership: any) => {
      const businessId = Number(membership.business.id)
      const [business, cards] = await Promise.all([
        kv.get(`business:${businessId}`),
        kv.getByPrefix(`rfid-card:${businessId}:`),
      ])
      const activeCard = cards.find(
        (card: any) =>
          card.ownerId === membership.ownerId &&
          card.status === "active" &&
          normalizePhone(card.phone ?? "") === normalizePhone(profile.phone),
      )
      return {
        ...membership,
        business: business ?? membership.business,
        rfidCardNumber: activeCard?.maskedIdentifier,
      }
    }),
  )
  return c.json({ memberships: hydrated })
})

app.get(`${prefix}/customer-balance`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role !== "business")
    return c.json({ error: "Only businesses can view customer balances." }, 403)
  const businessId = Number(c.req.query("businessId"))
  const phone = c.req.query("phone") ?? ""
  if (!businessId || !phone)
    return c.json({ error: "Business and customer phone are required." }, 400)
  if (!(await ownedBusiness(businessId, user.id)))
    return c.json({ error: "You do not own this business." }, 403)
  const membership = await kv.get(
    `pending:${normalizePhone(phone)}:${businessId}`,
  )
  if (!membership || membership.ownerId !== user.id)
    return c.json({ error: "Customer membership not found." }, 404)
  const ownerState = (await kv.get(`state:${user.id}`)) ?? {}
  const activities = mergeDeliveryRefundAudit(ownerState.activities ?? [], await deliveryRefundAudit(businessId)).filter(
    (activity: any) =>
      Number(activity.businessId) === businessId &&
      normalizePhone(activity.phone) === normalizePhone(phone),
  )
  return c.json({
    balance: Number(membership.points ?? 0),
    updatedAt: membership.updatedAt,
    activities,
  })
})

const billingSettingsResponse = (row: any) =>
  row
    ? {
        businessId: Number(row.business_id),
        legalName: row.legal_name,
        gstin: row.gstin ?? "",
        addressLine1: row.address_line_1,
        addressLine2: row.address_line_2 ?? "",
        city: row.city,
        stateName: row.state_name,
        stateCode: row.state_code,
        postalCode: row.postal_code,
        invoicePrefix: row.invoice_prefix,
        creditNotePrefix: row.credit_note_prefix,
        pointsPerRupee: Number(row.points_per_rupee),
        receiptFooter: row.receipt_footer ?? "",
        stockMovementRules: validStockMovementRules(row.stock_movement_rules)
          ? row.stock_movement_rules
          : defaultStockMovementRules,
        barcodeLabel: {
          sheetWidthMm: Number(row.barcode_label_settings?.sheetWidthMm ?? 100),
          sheetHeightMm: Number(
            row.barcode_label_settings?.sheetHeightMm ?? 25,
          ),
          stickersPerSheet: Number(
            row.barcode_label_settings?.stickersPerSheet ?? 2,
          ),
          paddingMm: Number(row.barcode_label_settings?.paddingMm ?? 1.5),
          barcodeHeightMm: Number(
            row.barcode_label_settings?.barcodeHeightMm ?? 15,
          ),
          barcodeModuleWidth: Number(
            row.barcode_label_settings?.barcodeModuleWidth ?? 1.4,
          ),
          textSizePt: Number(row.barcode_label_settings?.textSizePt ?? 8),
          mrpSizePt: Number(row.barcode_label_settings?.mrpSizePt ?? 13),
          showBusinessName:
            row.barcode_label_settings?.showBusinessName !== false,
          businessName: String(
            row.barcode_label_settings?.businessName ?? row.legal_name ?? "",
          ).slice(0, 80),
          showBarcodeValue:
            row.barcode_label_settings?.showBarcodeValue !== false,
          showName: row.barcode_label_settings?.showName !== false,
          showPrice: row.barcode_label_settings?.showPrice === true,
          showSku: row.barcode_label_settings?.showSku === true,
          showHsn: row.barcode_label_settings?.showHsn === true,
          showBrand: row.barcode_label_settings?.showBrand === true,
          showSize: row.barcode_label_settings?.showSize === true,
          customText: String(
            row.barcode_label_settings?.customText ?? "",
          ).slice(0, 80),
        },
        catalogCustomFields: Array.isArray(row.catalog_custom_fields)
          ? row.catalog_custom_fields
          : [],
        catalogCustomOptions:
          row.catalog_option_values?.custom &&
          typeof row.catalog_option_values.custom === "object"
            ? row.catalog_option_values.custom
            : {},
        catalogOptions: {
          brands: Array.isArray(row.catalog_option_values?.brands)
            ? row.catalog_option_values.brands
            : [],
          designs: Array.isArray(row.catalog_option_values?.designs)
            ? row.catalog_option_values.designs
            : [],
          sizes: Array.isArray(row.catalog_option_values?.sizes)
            ? row.catalog_option_values.sizes
            : [],
          categories: Array.isArray(row.catalog_option_values?.categories)
            ? row.catalog_option_values.categories
            : [],
        },
      }
    : null

const catalogResponse = (row: any) => ({
  id: row.id,
  businessId: Number(row.business_id),
  itemType: row.item_type,
  name: row.name,
  category: row.category ?? "",
  brand: row.brand ?? "",
  design: row.design ?? "",
  size: row.size ?? "",
  sku: row.sku ?? "",
  barcode: row.barcode ?? "",
  hsnSac: row.hsn_sac,
  unit: row.unit,
  pricePaise: Number(row.price_paise),
  costPricePaise:
    row.cost_price_paise == null ? null : Number(row.cost_price_paise),
  gstRateBps: Number(row.gst_rate_bps),
  priceIncludesTax: Boolean(row.price_includes_tax),
  stockQuantity: row.stock_quantity == null ? null : Number(row.stock_quantity),
  customValues:
    row.custom_values && typeof row.custom_values === "object"
      ? row.custom_values
      : {},
  discountType: ["percent", "fixed"].includes(row.discount_type)
    ? row.discount_type
    : "none",
  discountValue: Number(row.discount_value ?? 0),
  active: Boolean(row.active),
})

app.get(`${prefix}/billing/settings`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const { data, error } = await adminClient()
    .from("billing_settings")
    .select("*")
    .eq("business_id", businessId)
    .maybeSingle()
  if (error) throw error
  return c.json({ settings: billingSettingsResponse(data) })
})

app.put(`${prefix}/billing/settings`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  if (body.stockMovementRules !== undefined && !validStockMovementRules(body.stockMovementRules))
    return c.json({ error: "Enter increasing Fast, Slow, and Dead days (1–3650) and a positive fast sales quantity with up to three decimals." }, 400)
  const gstin = String(body.gstin ?? "")
    .trim()
    .toUpperCase()
  if (gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin))
    return c.json(
      { error: "Enter a valid 15-character GSTIN or leave it blank." },
      400,
    )
  const required = [
    "legalName",
    "addressLine1",
    "city",
    "stateName",
    "stateCode",
    "postalCode",
  ]
  if (required.some((field) => !String(body[field] ?? "").trim()))
    return c.json({ error: "Complete all required seller details." }, 400)
  const prefixValue = (value: unknown, fallback: string) =>
    String(value || fallback)
      .trim()
      .toUpperCase()
  const invoicePrefix = prefixValue(body.invoicePrefix, "INV")
  const creditNotePrefix = prefixValue(body.creditNotePrefix, "CN")
  if (
    !/^[A-Z0-9/-]{1,12}$/.test(invoicePrefix) ||
    !/^[A-Z0-9/-]{1,12}$/.test(creditNotePrefix)
  )
    return c.json(
      {
        error: "Document prefixes can contain only letters, numbers, /, and -.",
      },
      400,
    )
  const catalogCustomFields = Array.isArray(body.catalogCustomFields)
    ? body.catalogCustomFields
        .map((field: unknown) => String(field).trim().slice(0, 40))
        .filter(Boolean)
        .filter(
          (field: string, index: number, fields: string[]) =>
            fields.findIndex(
              (current) => current.toLowerCase() === field.toLowerCase(),
            ) === index,
        )
        .slice(0, 12)
    : []
  const textOptions = (group: string) =>
    Array.isArray(body.catalogOptions?.[group])
      ? body.catalogOptions[group]
          .map((value: unknown) => String(value).trim().slice(0, 80))
          .filter(Boolean)
          .filter(
            (value: string, index: number, values: string[]) =>
              values.findIndex(
                (current) => current.toLowerCase() === value.toLowerCase(),
              ) === index,
          )
          .slice(0, 60)
      : []
  const customOptions = Object.fromEntries(
    catalogCustomFields.map((field: string) => [
      field,
      Array.isArray(body.catalogCustomOptions?.[field])
        ? body.catalogCustomOptions[field]
            .map((value: unknown) => String(value).trim().slice(0, 80))
            .filter(Boolean)
            .filter(
              (value: string, index: number, values: string[]) =>
                values.findIndex(
                  (current) => current.toLowerCase() === value.toLowerCase(),
                ) === index,
            )
            .slice(0, 60)
        : [],
    ]),
  )
  const boundedBarcodeNumber = (
    value: unknown,
    fallback: number,
    minimum: number,
    maximum: number,
  ) => {
    const number = value == null || value === "" ? NaN : Number(value)
    return Math.min(maximum, Math.max(minimum, Number.isFinite(number) ? number : fallback))
  }
  const rawBarcodeLabel = body.barcodeLabel ?? {}
  const barcodeLabel = {
    sheetWidthMm: boundedBarcodeNumber(
      rawBarcodeLabel.sheetWidthMm,
      100,
      30,
      300,
    ),
    sheetHeightMm: boundedBarcodeNumber(
      rawBarcodeLabel.sheetHeightMm,
      25,
      15,
      100,
    ),
    stickersPerSheet: Math.round(
      boundedBarcodeNumber(rawBarcodeLabel.stickersPerSheet, 2, 1, 6),
    ),
    paddingMm: boundedBarcodeNumber(rawBarcodeLabel.paddingMm, 1.5, 0, 10),
    barcodeHeightMm: boundedBarcodeNumber(
      rawBarcodeLabel.barcodeHeightMm,
      15,
      6,
      80,
    ),
    barcodeModuleWidth: boundedBarcodeNumber(
      rawBarcodeLabel.barcodeModuleWidth,
      1.4,
      0.8,
      3,
    ),
    textSizePt: boundedBarcodeNumber(rawBarcodeLabel.textSizePt, 8, 6, 16),
    mrpSizePt: boundedBarcodeNumber(rawBarcodeLabel.mrpSizePt, 13, 6, 24),
    showBusinessName: rawBarcodeLabel.showBusinessName !== false,
    businessName: cleanText(rawBarcodeLabel.businessName ?? body.legalName, 80),
    showBarcodeValue: rawBarcodeLabel.showBarcodeValue !== false,
    showName: rawBarcodeLabel.showName !== false,
    showPrice: rawBarcodeLabel.showPrice === true,
    showSku: rawBarcodeLabel.showSku === true,
    showHsn: rawBarcodeLabel.showHsn === true,
    showBrand: rawBarcodeLabel.showBrand === true,
    showSize: rawBarcodeLabel.showSize === true,
    customText: cleanText(rawBarcodeLabel.customText, 80),
  }
  const row = {
    business_id: businessId,
    owner_user_id: businessOwnerId,
    legal_name: String(body.legalName).trim().slice(0, 160),
    gstin,
    address_line_1: String(body.addressLine1).trim().slice(0, 200),
    address_line_2:
      String(body.addressLine2 ?? "")
        .trim()
        .slice(0, 200) || null,
    city: String(body.city).trim().slice(0, 80),
    state_name: String(body.stateName).trim().slice(0, 80),
    state_code: String(body.stateCode).trim().padStart(2, "0").slice(0, 2),
    postal_code: String(body.postalCode).replace(/\D/g, "").slice(0, 6),
    invoice_prefix: invoicePrefix,
    credit_note_prefix: creditNotePrefix,
    points_per_rupee: Math.max(
      0,
      Math.min(1000, Number(body.pointsPerRupee) || 0),
    ),
    receipt_footer: String(body.receiptFooter ?? "")
      .trim()
      .slice(0, 500),
    barcode_label_settings: barcodeLabel,
    ...(body.stockMovementRules === undefined ? {} : {
      stock_movement_rules: {
        fastDays: body.stockMovementRules.fastDays,
        fastMinimum: body.stockMovementRules.fastMinimum,
        slowDays: body.stockMovementRules.slowDays,
        deadDays: body.stockMovementRules.deadDays,
      },
    }),
    catalog_custom_fields: catalogCustomFields,
    catalog_option_values: {
      brands: textOptions("brands"),
      designs: textOptions("designs"),
      sizes: textOptions("sizes"),
      categories: textOptions("categories"),
      custom: customOptions,
    },
    updated_at: new Date().toISOString(),
  }
  const { data, error } = await adminClient()
    .from("billing_settings")
    .upsert(row)
    .select("*")
    .single()
  if (error) {
    console.error("Billing settings save failed", { code: error.code })
    if (["42703", "42P01", "PGRST204", "PGRST205"].includes(error.code)) {
      return c.json(
        { error: "Billing settings could not be saved because the server database schema is out of date." },
        503,
      )
    }
    return c.json(
      { error: "Unable to save billing settings. Check the submitted values." },
      400,
    )
  }
  return c.json({ settings: billingSettingsResponse(data) })
})

app.get(`${prefix}/billing/catalog`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const query = String(c.req.query("query") ?? "").trim()
  const status = String(c.req.query("status") ?? "active")
  const offset = Math.max(0, Number(c.req.query("offset")) || 0)
  const limit = Math.max(
    1,
    Math.min(1000, Number(c.req.query("limit")) || 1000),
  )
  let request = adminClient()
    .from("billing_catalog_items")
    .select("*")
    .eq("business_id", businessId)
    .order("name")
  if (status !== "all") request = request.eq("active", status === "active")
  if (query)
    request = request.or(
      `name.ilike.%${query.replace(/[%(),]/g, "")}%,brand.ilike.%${query.replace(/[%(),]/g, "")}%,design.ilike.%${query.replace(/[%(),]/g, "")}%,size.ilike.%${query.replace(/[%(),]/g, "")}%,category.ilike.%${query.replace(/[%(),]/g, "")}%,sku.ilike.%${query.replace(/[%(),]/g, "")}%,barcode.ilike.%${query.replace(/[%(),]/g, "")}%,hsn_sac.ilike.%${query.replace(/[%(),]/g, "")}%`,
    )
  const { data, error } = await request.range(offset, offset + limit - 1)
  if (error) throw error
  return c.json({ items: (data ?? []).map(catalogResponse) })
})

app.delete(`${prefix}/billing/catalog`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  if (
    !(await checkRateLimit(
      "catalog-delete",
      `${businessOwnerId}:${businessId}`,
      5,
      15 * 60 * 1000,
    ))
  )
    return c.json(
      { error: "Too many stock-list deletion attempts. Try again later." },
      429,
    )
  const suppliedPinHash = await hashText(cleanText(body.pin, 32))
  const expectedPinHash =
    "0d0cc2f70a66eb5c6f054ad27da54fbfea2141fed08c7837ac34cc7f617cec3d"
  if (!(await secureTextEqual(suppliedPinHash, expectedPinHash)))
    return c.json(
      { error: "The stock-list deletion password is incorrect." },
      403,
    )
  const { data, error } = await adminClient()
    .from("billing_catalog_items")
    .delete()
    .eq("business_id", businessId)
    .eq("owner_user_id", businessOwnerId)
    .select("id")
  if (error)
    return c.json(
      { error: error.message ?? "Unable to delete the stock list." },
      400,
    )
  return c.json({ deletedCount: data?.length ?? 0 })
})

const catalogRow = (
  body: any,
  userId: string,
  businessId: number,
  id: string,
) => {
  const gstRateBps = Number(body.gstRateBps)
  const discountType = ["percent", "fixed"].includes(body.discountType)
    ? body.discountType
    : "none"
  const discountValue = Math.max(0, Number(body.discountValue) || 0)
  if (!String(body.name ?? "").trim() || !String(body.hsnSac ?? "").trim())
    throw new Error("Item name and HSN/SAC are required.")
  if (!validGstRates.has(gstRateBps))
    throw new Error("Choose a supported GST rate.")
  if (discountType === "percent" && discountValue > 100)
    throw new Error("Percentage discount cannot exceed 100%.")
  return {
    id,
    business_id: businessId,
    owner_user_id: userId,
    item_type: body.itemType === "service" ? "service" : "product",
    name: String(body.name).trim().slice(0, 160),
    category:
      String(body.category ?? "")
        .trim()
        .slice(0, 80) || null,
    brand:
      String(body.brand ?? "")
        .trim()
        .slice(0, 80) || null,
    design:
      String(body.design ?? "")
        .trim()
        .slice(0, 80) || null,
    size:
      String(body.size ?? "")
        .trim()
        .slice(0, 80) || null,
    sku:
      String(body.sku ?? "")
        .trim()
        .slice(0, 80) || null,
    barcode:
      String(body.barcode ?? "")
        .trim()
        .slice(0, 120) || null,
    hsn_sac: String(body.hsnSac).trim().slice(0, 24),
    unit: String(body.unit || "unit")
      .trim()
      .slice(0, 24),
    price_paise: normalizeMoney(body.pricePaise),
    cost_price_paise:
      body.costPricePaise === null || body.costPricePaise === ""
        ? null
        : normalizeMoney(body.costPricePaise),
    gst_rate_bps: gstRateBps,
    price_includes_tax: body.priceIncludesTax !== false,
    stock_quantity:
      body.stockQuantity === null || body.stockQuantity === ""
        ? null
        : Math.round(Number(body.stockQuantity) * 1000) / 1000,
    custom_values:
      body.customValues && typeof body.customValues === "object"
        ? Object.fromEntries(
            Object.entries(body.customValues)
              .slice(0, 12)
              .map(([key, value]) => [
                String(key).slice(0, 40),
                String(value ?? "").slice(0, 160),
              ]),
          )
        : {},
    discount_type: discountType,
    discount_value:
      discountType === "none" ? 0 : Math.round(discountValue * 100) / 100,
    active: body.active !== false,
    updated_at: new Date().toISOString(),
  }
}

const writeDatedCatalog = (
  rows: unknown[], businessId: number, ownerId: string, source: "manual" | "excel", update: boolean,
) => adminClient().rpc("perklyn_write_dated_catalog", {
  p_rows: rows, p_business_id: businessId, p_owner_id: ownerId, p_source: source, p_update: update,
})

app.post(`${prefix}/billing/catalog`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  try {
    const row = catalogRow(body, businessOwnerId, businessId, crypto.randomUUID())
    const { data, error } = await writeDatedCatalog([row], businessId, businessOwnerId, "manual", false)
      .single()
    if (error) throw error
    return c.json({ item: catalogResponse(data) }, 201)
  } catch (error: any) {
    return c.json(
      {
        error: error?.message?.includes("duplicate")
          ? "SKU or barcode already exists for this business."
          : (error?.message ?? "Unable to save item."),
      },
      400,
    )
  }
})

app.post(`${prefix}/billing/catalog/bulk`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : []
  if (rows.length === 0)
    return c.json({ error: "Add at least one product to import." }, 400)

  const lookupExisting = async (
    column: "barcode" | "sku",
    values: string[],
  ) => {
    const existing = new Set<string>()
    const uniqueValues = Array.from(new Set(values.filter(Boolean)))
    for (let index = 0; index < uniqueValues.length; index += 100) {
      const { data, error } = await adminClient()
        .from("billing_catalog_items")
        .select(column)
        .eq("business_id", businessId)
        .in(column, uniqueValues.slice(index, index + 100))
      if (error) throw error
      ;(data ?? []).forEach((item: any) => {
        if (item[column]) existing.add(String(item[column]))
      })
    }
    return existing
  }

  try {
    const [existingBarcodes, existingSkus] = await Promise.all([
      lookupExisting(
        "barcode",
        rows.map((row: any) => String(row?.item?.barcode ?? "").trim()),
      ),
      lookupExisting(
        "sku",
        rows.map((row: any) => String(row?.item?.sku ?? "").trim()),
      ),
    ])
    const seenBarcodes = new Set<string>()
    const seenSkus = new Set<string>()
    const errors: any[] = []
    const validRows: {
      input: any
      row: any
    }[] = []

    rows.forEach((input: any) => {
      const barcode = String(input?.item?.barcode ?? "").trim()
      const sku = String(input?.item?.sku ?? "").trim()
      const rowErrors: string[] = []
      if (
        barcode &&
        (existingBarcodes.has(barcode) || seenBarcodes.has(barcode))
      )
        rowErrors.push("Barcode already exists.")
      if (sku && (existingSkus.has(sku) || seenSkus.has(sku)))
        rowErrors.push("SKU already exists.")
      try {
        const row = catalogRow(
          input?.item ?? {},
          businessOwnerId,
          businessId,
          crypto.randomUUID(),
        )
        const receiptDate = parseStockAddedDate(input?.stockAddedDate)
        if (rowErrors.length === 0) validRows.push({ input, row: { ...row, stock_added_date: receiptDate } })
      } catch (error: any) {
        rowErrors.push(error?.message ?? "Invalid catalog item.")
      }
      if (barcode) seenBarcodes.add(barcode)
      if (sku) seenSkus.add(sku)
      if (rowErrors.length > 0)
        errors.push({
          sourceRow: Number(input?.sourceRow ?? 0),
          source: input?.source ?? {},
          error: rowErrors.join(" "),
        })
    })

    const imported: any[] = []
    if (validRows.length > 0) {
      const { data, error } = await writeDatedCatalog(validRows.map((item) => item.row), businessId, businessOwnerId, "excel", false)
      if (!error) {
        imported.push(...(data ?? []).map(catalogResponse))
      } else {
        for (const item of validRows) {
          const { data: inserted, error: insertError } = await writeDatedCatalog([item.row], businessId, businessOwnerId, "excel", false)
            .single()
          if (insertError) {
            errors.push({
              sourceRow: Number(item.input?.sourceRow ?? 0),
              source: item.input?.source ?? {},
              error: insertError.message?.includes("duplicate")
                ? "SKU or barcode already exists."
                : insertError.message,
            })
          } else {
            imported.push(catalogResponse(inserted))
          }
        }
      }
    }

    let updatedSettings: any = null
    let optionSyncWarning = ""
    if (imported.length > 0) {
      const { data: currentSettings, error: settingsLoadError } =
        await adminClient()
          .from("billing_settings")
          .select("*")
          .eq("business_id", businessId)
          .maybeSingle()
      if (settingsLoadError || !currentSettings) {
        optionSyncWarning =
          "Products were imported, but catalog options could not be updated."
      } else {
        const mergeValues = (
          existing: unknown,
          additions: unknown[],
          limit: number,
        ) =>
          [
            ...(Array.isArray(existing) ? existing : []),
            ...additions
              .map((value) => String(value ?? "").trim())
              .filter(Boolean),
          ]
            .filter(
              (value, index, values) =>
                values.findIndex(
                  (candidate) =>
                    String(candidate).toLowerCase() ===
                    String(value).toLowerCase(),
                ) === index,
            )
            .slice(0, limit)
        const currentOptionValues =
          currentSettings.catalog_option_values &&
          typeof currentSettings.catalog_option_values === "object"
            ? currentSettings.catalog_option_values
            : {}
        const importedCustomFields = imported.flatMap((item: any) =>
          Object.keys(item.customValues ?? {}),
        )
        const customFields = mergeValues(
          currentSettings.catalog_custom_fields,
          importedCustomFields,
          12,
        )
        const customOptions = Object.fromEntries(
          customFields.map((field: any) => [
            field,
            mergeValues(
              currentOptionValues.custom?.[field],
              imported.map(
                (item: any) =>
                  Object.entries(item.customValues ?? {}).find(
                    ([key]) =>
                      key.toLowerCase() === String(field).toLowerCase(),
                  )?.[1],
              ),
              60,
            ),
          ]),
        )
        const nextOptionValues = {
          ...currentOptionValues,
          brands: mergeValues(
            currentOptionValues.brands,
            imported.map((item: any) => item.brand),
            60,
          ),
          designs: mergeValues(
            currentOptionValues.designs,
            imported.map((item: any) => item.design),
            60,
          ),
          sizes: mergeValues(
            currentOptionValues.sizes,
            imported.map((item: any) => item.size),
            60,
          ),
          categories: mergeValues(
            currentOptionValues.categories,
            imported.map((item: any) => item.category),
            60,
          ),
          custom: customOptions,
        }
        const { data: savedSettings, error: settingsSaveError } =
          await adminClient()
            .from("billing_settings")
            .update({
              catalog_custom_fields: customFields,
              catalog_option_values: nextOptionValues,
              updated_at: new Date().toISOString(),
            })
            .eq("business_id", businessId)
            .select("*")
            .single()
        if (settingsSaveError) {
          optionSyncWarning =
            "Products were imported, but catalog options could not be updated."
        } else {
          updatedSettings = billingSettingsResponse(savedSettings)
        }
      }
    }

    return c.json({
      importedCount: imported.length,
      items: imported,
      errors,
      settings: updatedSettings,
      optionSyncWarning,
    })
  } catch (error: any) {
    return c.json(
      { error: error?.message ?? "Unable to import the catalog." },
      400,
    )
  }
})

app.post(`${prefix}/billing/catalog/bulk-edit`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : []
  if (rows.length === 0)
    return c.json({ error: "Add at least one product to update." }, 400)

  try {
    const itemIds = Array.from(
      new Set(
        rows
          .map((input: any) => String(input?.itemId ?? "").trim())
          .filter(Boolean),
      ),
    )
    const ownedIds = new Set<string>()
    for (let index = 0; index < itemIds.length; index += 100) {
      const { data, error } = await adminClient()
        .from("billing_catalog_items")
        .select("id")
        .eq("business_id", businessId)
        .eq("owner_user_id", businessOwnerId)
        .in("id", itemIds.slice(index, index + 100))
      if (error) throw error
      ;(data ?? []).forEach((item: any) => ownedIds.add(String(item.id)))
    }

    const errors: any[] = []
    const seenIds = new Set<string>()
    const validRows: {
      input: any
      row: any
    }[] = []
    rows.forEach((input: any) => {
      const itemId = String(input?.itemId ?? "").trim()
      const rowErrors: string[] = []
      if (!itemId) rowErrors.push("Item ID is required.")
      else if (!ownedIds.has(itemId))
        rowErrors.push("Item ID was not found in this business.")
      else if (seenIds.has(itemId))
        rowErrors.push("Item ID is duplicated in this workbook.")
      if (itemId) seenIds.add(itemId)
      try {
        const row = catalogRow(input?.item ?? {}, businessOwnerId, businessId, itemId)
        const receiptDate = parseStockAddedDate(input?.stockAddedDate)
        if (rowErrors.length === 0) validRows.push({ input, row: { ...row, stock_added_date: receiptDate } })
      } catch (error: any) {
        rowErrors.push(error?.message ?? "Invalid catalog item.")
      }
      if (rowErrors.length > 0)
        errors.push({
          sourceRow: Number(input?.sourceRow ?? 0),
          source: input?.source ?? {},
          error: rowErrors.join(" "),
        })
    })

    const updated: any[] = []
    if (validRows.length > 0) {
      const { data, error } = await writeDatedCatalog(validRows.map((item) => item.row), businessId, businessOwnerId, "excel", true)
      if (!error) {
        updated.push(...(data ?? []).map(catalogResponse))
      } else {
        for (const item of validRows) {
          const { data: saved, error: saveError } = await writeDatedCatalog([item.row], businessId, businessOwnerId, "excel", true)
            .single()
          if (saveError) {
            errors.push({
              sourceRow: Number(item.input?.sourceRow ?? 0),
              source: item.input?.source ?? {},
              error: saveError.message?.includes("duplicate")
                ? "SKU or barcode already exists."
                : saveError.message,
            })
          } else {
            updated.push(catalogResponse(saved))
          }
        }
      }
    }

    return c.json({
      importedCount: 0,
      updatedCount: updated.length,
      items: updated,
      errors,
    })
  } catch (error: any) {
    return c.json(
      { error: error?.message ?? "Unable to update the catalog." },
      400,
    )
  }
})

app.put(`${prefix}/billing/catalog/:id`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  try {
    const row = catalogRow(body, businessOwnerId, businessId, c.req.param("id"))
    const { data, error } = await writeDatedCatalog([row], businessId, businessOwnerId, "manual", true)
      .single()
    if (error) throw error
    return c.json({ item: catalogResponse(data) })
  } catch (error: any) {
    return c.json({ error: error?.message ?? "Unable to update item." }, 400)
  }
})

app.get(`${prefix}/billing/customers`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  const query = String(c.req.query("query") ?? "")
    .trim()
    .toLowerCase()
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const state = (await kv.get(`state:${businessOwnerId}`)) ?? {}
  if (actor.actorType === "worker" && query.length < 2) return c.json({ customers: [] })
  const customers = (state.customers ?? [])
    .filter(
      (customer: any) =>
        !query ||
        `${customer.name} ${customer.phone} ${customer.id}`
          .toLowerCase()
          .includes(query),
    )
    .slice(0, actor.actorType === "worker" ? 100 : 30)
  const results = actor.actorType === "worker"
    ? (await Promise.all(customers.map(async (customer: any) => {
        const membership = await kv.get(`pending:${normalizePhone(customer.phone)}:${businessId}`)
        return membership?.ownerId === businessOwnerId ? { ...customer, points: membership.points } : null
      }))).filter(Boolean).slice(0, 30)
    : customers
  return c.json({
    customers: results.map((customer: any) => ({
      id: String(customer.id),
      name: customer.name,
      phone: customer.phone,
      maskedPhone: maskPhone(customer.phone),
      points: Number(customer.points ?? 0),
    })),
  })
})

app.post(`${prefix}/billing/customers`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const business = await ownedBusiness(businessId, businessOwnerId, "billing")
  if (!business) return c.json({ error: billingAccessMessage }, 403)
  const name = String(body.name ?? "")
    .trim()
    .slice(0, 120)
  const phone = String(body.phone ?? "")
    .trim()
    .slice(0, 40)
  const normalizedPhone = normalizePhone(phone)
  if (!name || normalizedPhone.length < 7)
    return c.json(
      { error: "Enter a customer name and valid phone number." },
      400,
    )
  if (actor.actorType === "worker") {
    if (normalizedPhone.length > 15) return c.json({ error: "Enter a valid customer phone number." }, 400)
    const result = await saveWorkerCustomer(business, businessOwnerId, name, phone)
    if (!result) return c.json({ error: "Unable to add this customer." }, 409)
    return c.json({ ...result, customer: { ...result.customer, id: String(result.customer.id) } }, result.created ? 201 : 200)
  }
  const state = (await kv.get(`state:${businessOwnerId}`)) ?? {}
  const customers = Array.isArray(state.customers) ? state.customers : []
  let customer = customers.find(
    (item: any) => normalizePhone(item.phone) === normalizedPhone,
  )
  if (!customer) {
    customer = {
      id: Date.now(),
      name,
      phone,
      points: 0,
      reward: "Welcome reward",
      joined: new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(
        new Date(),
      ),
    }
    state.customers = [customer, ...customers]
    await kv.set(`state:${businessOwnerId}`, state)
  }
  const membershipKey = `pending:${normalizedPhone}:${businessId}`
  const membership = await kv.get(membershipKey)
  if (!membership) {
    await writeMembership(membershipKey, {
      business,
      ownerId: businessOwnerId,
      customerName: customer.name,
      phone: customer.phone,
      points: Number(customer.points ?? 0),
      reward: customer.reward ?? "Welcome reward",
      updatedAt: new Date().toISOString(),
    }, null, false)
  }
  const customerLogin = await resolveCustomerUser(customer.phone)
  await indexBusinessMember(
    businessId,
    { phone: customer.phone, name: customer.name },
    customerLogin?.userId,
  )
  if (!membership && customerLogin) {
    background(
      dispatchNotification(customerLogin.userId, "customer", {
        type: "member_joined",
        category: "loyaltyActivity",
        title: `Added to ${business.name}`,
        body: `${business.name} added you to their loyalty program. You can now earn points from purchases.`,
        businessId,
        businessName: business.name,
      }),
    )
  }
  return c.json(
    {
      customer: {
        id: String(customer.id),
        name: customer.name,
        phone: customer.phone,
        maskedPhone: maskPhone(customer.phone),
        points: Number(customer.points ?? 0),
      },
      created: !membership,
    },
    membership ? 200 : 201,
  )
})

app.post(`${prefix}/billing/quote`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const { data: settings } = await adminClient()
    .from("billing_settings")
    .select("*")
    .eq("business_id", businessId)
    .maybeSingle()
  if (!settings)
    return c.json(
      { error: "Complete billing settings before creating a bill." },
      409,
    )
  try {
    if (body.couponCode && !(await checkRateLimit("billing-coupon-quote", String(businessId), 60, 60_000)))
      return c.json({ error: "Too many coupon checks. Try again shortly." }, 429)
    const coupon = body.couponCode ? await checkoutCoupon(body, businessId, businessOwnerId) : null
    const quote = calculateBillingQuote(
      body.lines,
      body.cartDiscountPaise,
      settings.state_code,
      String(body.placeOfSupplyCode || settings.state_code),
      coupon,
    )
    const points = body.customer?.phone || body.customerPhone
      ? Math.floor((Math.max(0, quote.totalPaise) * Number(settings.points_per_rupee)) / 100)
      : 0
    if (body.payLater === true) {
      const { error } = await adminClient()
        .from("billing_invoices")
        .select("pay_later_amount_paise,pay_later_payment_id")
        .eq("business_id", businessId)
        .limit(0)
      if (error?.code === "42703" || error?.code === "PGRST204")
        return c.json({
          code: "PAY_LATER_SETUP_REQUIRED",
          error: "Pay Later setup is incomplete. Ask the owner to apply the Pay Later database migrations and redeploy the Supabase Edge Function, then retry.",
        }, 503)
      if (error) return c.json({ error: "Unable to check Pay Later setup. Try again shortly." }, 503)
      return c.json({ quote, points, splitPayLaterReady: true })
    }
    return c.json({ quote, points })
  } catch (error: any) {
    return c.json({ error: error?.message ?? "Unable to calculate bill." }, 400)
  }
})

const invoiceSummaryResponse = (row: any) => ({
  id: row.id,
  invoiceNumber: row.invoice_number,
  status: row.status,
  customerName: row.customer_name ?? undefined,
  customerPhone: row.customer_phone ?? undefined,
  totalPaise: Number(row.total_paise),
  couponDiscountPaise: Number(row.coupon_discount_paise ?? 0),
  purchaseSubtotalPaise: Number(
    row.purchase_subtotal_paise ?? row.subtotal_paise,
  ),
  returnSubtotalPaise: Number(row.return_subtotal_paise ?? 0),
  transactionType: row.transaction_type === "return" ? "return" : "sale",
  pointsAwarded: Number(row.points_awarded),
  pointsReversed: Number(row.points_reversed),
  createdAt: row.created_at,
  payLater: Boolean(row.pay_later),
  payLaterPaidAt: row.pay_later_paid_at ?? null,
  amountDuePaise: row.pay_later && !row.pay_later_paid_at ? Number(row.pay_later_amount_paise ?? row.total_paise) : 0,
})

const accountingAccountNames: Record<string, string> = {
  RECEIVABLES: "Accounts receivable",
  CASH: "Cash",
  BANK: "Bank",
  UPI: "UPI",
  CARD: "Card clearing",
  INVENTORY: "Stock on hand",
  INPUT_CGST: "Input CGST",
  INPUT_SGST: "Input SGST",
  INPUT_IGST: "Input IGST",
  OUTPUT_CGST: "Output CGST",
  OUTPUT_SGST: "Output SGST",
  OUTPUT_IGST: "Output IGST",
  OWNER_CAPITAL: "Owner capital",
  OWNER_DRAWINGS: "Owner withdrawals",
  SALES: "Sales",
  OTHER_INCOME: "Other income",
  PURCHASES: "Purchases",
  EXPENSE_GENERAL: "General expense",
  EXPENSE_RENT: "Rent",
  EXPENSE_SALARY: "Salary and wages",
  EXPENSE_UTILITIES: "Utilities",
  EXPENSE_TRANSPORT: "Transport",
  EXPENSE_MARKETING: "Marketing",
  EXPENSE_OTHER: "Other expense",
}
const accountingPaymentAccounts = new Set(["CASH", "BANK", "UPI", "CARD"])
const accountingExpenseAccounts = new Set([
  "EXPENSE_GENERAL",
  "EXPENSE_RENT",
  "EXPENSE_SALARY",
  "EXPENSE_UTILITIES",
  "EXPENSE_TRANSPORT",
  "EXPENSE_MARKETING",
  "EXPENSE_OTHER",
])
const accountingLine = (
  accountCode: string,
  debitPaise = 0,
  creditPaise = 0,
) => ({ accountCode, debitPaise, creditPaise })
const accountingManualEntryResponse = (row: any) => ({
  id: row.id,
  entryDate: row.entry_date,
  entryType: row.entry_type,
  description: row.description,
  reference: row.reference ?? "",
  sourceType: row.source_type,
  sourceId: row.source_id ?? "",
  replacesEntryId: row.replaces_entry_id ?? null,
  voidedAt: row.voided_at ?? null,
  voidReason: row.void_reason ?? "",
  createdAt: row.created_at,
  lines: (row.accounting_journal_lines ?? []).map((line: any) =>
    accountingLine(
      line.account_code,
      Number(line.debit_paise),
      Number(line.credit_paise),
    ),
  ),
})
const accountingEntryTotal = (lines: any[]) =>
  lines.reduce(
    (total, line) => total + Math.max(0, Number(line.debitPaise) || 0),
    0,
  )

const accountingEntryFromBody = (body: any) => {
  const entryType = String(body.entryType ?? "")
  const amountPaise = normalizeMoney(body.amountPaise)
  if (amountPaise <= 0) throw new Error("Enter an amount greater than zero.")
  const paymentAccount = String(body.paymentAccount ?? "")
  if (!accountingPaymentAccounts.has(paymentAccount))
    throw new Error("Choose a valid payment account.")
  const description = cleanText(body.description, 180)
  if (!description) throw new Error("Add a short description.")
  const lines: any[] = []
  if (entryType === "expense" || entryType === "purchase") {
    const gstRateBps = validGstRates.has(Number(body.gstRateBps))
      ? Number(body.gstRateBps)
      : 0
    const taxMode = ["local", "interstate"].includes(body.taxMode)
      ? body.taxMode
      : "none"
    const basePaise =
      gstRateBps > 0 && taxMode !== "none"
        ? Math.round((amountPaise * 10000) / (10000 + gstRateBps))
        : amountPaise
    const taxPaise = amountPaise - basePaise
    const debitAccount =
      entryType === "purchase"
        ? "PURCHASES"
        : accountingExpenseAccounts.has(String(body.categoryAccount))
          ? String(body.categoryAccount)
          : "EXPENSE_GENERAL"
    lines.push(accountingLine(debitAccount, basePaise, 0))
    if (taxPaise > 0 && taxMode === "interstate") {
      lines.push(accountingLine("INPUT_IGST", taxPaise, 0))
    } else if (taxPaise > 0) {
      const cgst = Math.floor(taxPaise / 2)
      lines.push(accountingLine("INPUT_CGST", cgst, 0))
      lines.push(accountingLine("INPUT_SGST", taxPaise - cgst, 0))
    }
    lines.push(accountingLine(paymentAccount, 0, amountPaise))
  } else if (entryType === "capital") {
    lines.push(
      accountingLine(paymentAccount, amountPaise, 0),
      accountingLine("OWNER_CAPITAL", 0, amountPaise),
    )
  } else if (entryType === "withdrawal") {
    lines.push(
      accountingLine("OWNER_DRAWINGS", amountPaise, 0),
      accountingLine(paymentAccount, 0, amountPaise),
    )
  } else if (entryType === "other_income") {
    lines.push(
      accountingLine(paymentAccount, amountPaise, 0),
      accountingLine("OTHER_INCOME", 0, amountPaise),
    )
  } else if (entryType === "transfer") {
    const destinationAccount = String(body.destinationAccount ?? "")
    if (
      !accountingPaymentAccounts.has(destinationAccount) ||
      destinationAccount === paymentAccount
    )
      throw new Error("Choose two different payment accounts.")
    lines.push(
      accountingLine(destinationAccount, amountPaise, 0),
      accountingLine(paymentAccount, 0, amountPaise),
    )
  } else {
    throw new Error("Choose a valid accounting entry type.")
  }
  return {
    entryType,
    entryDate: String(body.entryDate ?? "").slice(0, 10),
    description,
    reference: cleanText(body.reference, 100),
    lines,
  }
}

app.get(`${prefix}/billing/accounts`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, user.id, "accounts")))
    return c.json({ error: accountsAccessMessage }, 403)

  const [profileResult, catalogResult] = await Promise.all([
    adminClient()
      .from("accounting_profiles")
      .select("*")
      .eq("business_id", businessId)
      .maybeSingle(),
    adminClient()
      .from("billing_catalog_items")
      .select("id,name,stock_quantity,price_paise,cost_price_paise")
      .eq("business_id", businessId)
      .eq("item_type", "product"),
  ])
  if (profileResult.error) throw profileResult.error
  if (catalogResult.error) throw catalogResult.error
  const inventory = (catalogResult.data ?? []).reduce(
    (summary: any, item: any) => {
      const quantity = Math.max(0, Number(item.stock_quantity ?? 0))
      if (quantity <= 0) return summary
      summary.sellingEstimatePaise += Math.round(
        quantity * Number(item.price_paise ?? 0),
      )
      if (item.cost_price_paise == null) {
        summary.missingCostCount += 1
      } else {
        summary.costValuePaise += Math.round(
          quantity * Number(item.cost_price_paise),
        )
      }
      summary.stockedItemCount += 1
      return summary
    },
    {
      stockedItemCount: 0,
      missingCostCount: 0,
      costValuePaise: 0,
      sellingEstimatePaise: 0,
    },
  )
  const profile = profileResult.data
  if (!profile) {
    const { data: earliestInvoice } = await adminClient()
      .from("billing_invoices")
      .select("created_at")
      .eq("business_id", businessId)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle()
    return c.json({
      profile: null,
      inventory,
      accountNames: accountingAccountNames,
      entries: [],
      earliestInvoiceDate: earliestInvoice?.created_at
        ? String(earliestInvoice.created_at).slice(0, 10)
        : null,
    })
  }

  const [manualResult, invoiceResult, creditResult] = await Promise.all([
    adminClient()
      .from("accounting_journal_entries")
      .select("*,accounting_journal_lines(*)")
      .eq("business_id", businessId)
      .order("entry_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(2000),
    adminClient()
      .from("billing_invoices")
      .select("*,billing_payments(*)")
      .eq("business_id", businessId)
      .gte("created_at", `${profile.started_at}T00:00:00.000Z`)
      .order("created_at", { ascending: false })
      .limit(5000),
    adminClient()
      .from("billing_credit_notes")
      .select("*")
      .eq("business_id", businessId)
      .gte("created_at", `${profile.started_at}T00:00:00.000Z`)
      .order("created_at", { ascending: false })
      .limit(5000),
  ])
  if (manualResult.error) throw manualResult.error
  if (invoiceResult.error) throw invoiceResult.error
  if (creditResult.error) throw creditResult.error

  const manualEntries = (manualResult.data ?? []).map(
    accountingManualEntryResponse,
  )
  const isPayLaterSettlement = (invoice: any, payment: any) =>
    Boolean(invoice.pay_later_paid_at) && (!invoice.pay_later_payment_id || invoice.pay_later_payment_id === payment.id)
  const invoiceEntries = (invoiceResult.data ?? []).map((invoice: any) => {
    const lines = (invoice.billing_payments ?? []).filter((payment: any) => !isPayLaterSettlement(invoice, payment)).map((payment: any) =>
      accountingLine(
        String(payment.payment_mode).toUpperCase(),
        Number(payment.amount_paise),
        0,
      ),
    )
    if (invoice.pay_later) lines.push(accountingLine("RECEIVABLES", Number(invoice.pay_later_amount_paise ?? invoice.total_paise)))
    lines.push(accountingLine("SALES", 0, Number(invoice.taxable_paise)))
    if (Number(invoice.cgst_paise) > 0)
      lines.push(accountingLine("OUTPUT_CGST", 0, Number(invoice.cgst_paise)))
    if (Number(invoice.sgst_paise) > 0)
      lines.push(accountingLine("OUTPUT_SGST", 0, Number(invoice.sgst_paise)))
    if (Number(invoice.igst_paise) > 0)
      lines.push(accountingLine("OUTPUT_IGST", 0, Number(invoice.igst_paise)))
    return {
      id: `invoice:${invoice.id}`,
      entryDate: String(invoice.created_at).slice(0, 10),
      entryType: "sale",
      description: `Sale ${invoice.invoice_number}`,
      reference: invoice.customer_name ?? "",
      sourceType: "invoice",
      sourceId: invoice.id,
      voidedAt: null,
      createdAt: invoice.created_at,
      lines,
    }
  })
  const settlementEntries = (invoiceResult.data ?? []).flatMap((invoice: any) =>
    (invoice.billing_payments ?? []).filter((payment: any) => isPayLaterSettlement(invoice, payment)).map((payment: any) => ({
      id: `settlement:${payment.id}`,
      entryDate: String(payment.created_at).slice(0, 10),
      entryType: "payment",
      description: `Payment for ${invoice.invoice_number}`,
      reference: payment.reference ?? "",
      sourceType: "invoice",
      sourceId: invoice.id,
      voidedAt: null,
      createdAt: payment.created_at,
      lines: [
        accountingLine(String(payment.payment_mode).toUpperCase(), Number(payment.amount_paise)),
        accountingLine("RECEIVABLES", 0, Number(payment.amount_paise)),
      ],
    })),
  )
  const creditEntries = (creditResult.data ?? []).map((credit: any) => {
    const lines = [
      accountingLine("SALES", Number(credit.taxable_paise), 0),
      accountingLine(
        String(credit.refund_mode).toUpperCase(),
        0,
        Number(credit.total_paise),
      ),
    ]
    if (Number(credit.cgst_paise) > 0)
      lines.push(accountingLine("OUTPUT_CGST", Number(credit.cgst_paise), 0))
    if (Number(credit.sgst_paise) > 0)
      lines.push(accountingLine("OUTPUT_SGST", Number(credit.sgst_paise), 0))
    if (Number(credit.igst_paise) > 0)
      lines.push(accountingLine("OUTPUT_IGST", Number(credit.igst_paise), 0))
    return {
      id: `credit:${credit.id}`,
      entryDate: String(credit.created_at).slice(0, 10),
      entryType: "refund",
      description: `Refund ${credit.credit_note_number}`,
      reference: credit.reason,
      sourceType: "credit_note",
      sourceId: credit.id,
      voidedAt: null,
      createdAt: credit.created_at,
      lines,
    }
  })
  const entries = [...manualEntries, ...invoiceEntries, ...settlementEntries, ...creditEntries].sort(
    (left: any, right: any) =>
      String(right.entryDate).localeCompare(String(left.entryDate)) ||
      String(right.createdAt).localeCompare(String(left.createdAt)),
  )
  return c.json({
    profile: {
      businessId,
      startedAt: profile.started_at,
      openingStockPaise: Number(profile.opening_stock_paise),
    },
    inventory,
    accountNames: accountingAccountNames,
    entries,
  })
})

app.post(`${prefix}/billing/accounts/setup`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, user.id, "accounts")))
    return c.json({ error: accountsAccessMessage }, 403)
  const startedAt = String(body.startedAt ?? "").slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startedAt))
    return c.json({ error: "Choose a valid accounts start date." }, 400)
  if (startedAt > new Date().toISOString().slice(0, 10))
    return c.json({ error: "Accounts cannot start in the future." }, 400)
  const openingStockPaise = normalizeMoney(body.openingStockPaise)
  const openingBalances = [
    ["CASH", normalizeMoney(body.openingCashPaise)],
    ["BANK", normalizeMoney(body.openingBankPaise)],
    ["UPI", normalizeMoney(body.openingUpiPaise)],
    ["CARD", normalizeMoney(body.openingCardPaise)],
    ["INVENTORY", openingStockPaise],
  ] as const
  const totalOpening = openingBalances.reduce(
    (sum, [, amount]) => sum + amount,
    0,
  )
  const { data: existing } = await adminClient()
    .from("accounting_profiles")
    .select("business_id")
    .eq("business_id", businessId)
    .maybeSingle()
  if (existing)
    return c.json(
      { error: "Accounts are already set up for this business." },
      409,
    )
  const { error: profileError } = await adminClient()
    .from("accounting_profiles")
    .insert({
      business_id: businessId,
      owner_user_id: user.id,
      started_at: startedAt,
      opening_stock_paise: openingStockPaise,
    })
  if (profileError) throw profileError
  if (totalOpening > 0) {
    const lines: {
      account_code: string
      debit_paise: number
      credit_paise: number
    }[] = openingBalances
      .filter(([, amount]) => amount > 0)
      .map(([account, amount]) => ({
        account_code: account,
        debit_paise: amount,
        credit_paise: 0,
      }))
    lines.push({
      account_code: "OWNER_CAPITAL",
      debit_paise: 0,
      credit_paise: totalOpening,
    })
    const { error } = await adminClient().rpc("perklyn_post_accounting_entry", {
      p_entry: {
        id: crypto.randomUUID(),
        business_id: businessId,
        owner_user_id: user.id,
        entry_date: startedAt,
        entry_type: "opening",
        description: "Opening balances",
        source_type: "opening",
        source_id: String(businessId),
      },
      p_lines: lines,
    })
    if (error) {
      await adminClient()
        .from("accounting_profiles")
        .delete()
        .eq("business_id", businessId)
        .eq("owner_user_id", user.id)
      throw error
    }
  }
  return c.json({ ok: true }, 201)
})

const saveAccountingEntry = async (c: any, replaceEntryId?: string) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, user.id, "accounts")))
    return c.json({ error: accountsAccessMessage }, 403)
  try {
    const entry = accountingEntryFromBody(body)
    const { data: profile, error: profileError } = await adminClient()
      .from("accounting_profiles")
      .select("started_at")
      .eq("business_id", businessId)
      .single()
    if (profileError || !profile)
      throw new Error("Set up Accounts before adding an entry.")
    if (
      entry.entryDate < profile.started_at ||
      entry.entryDate > new Date().toISOString().slice(0, 10)
    )
      throw new Error("Entry date must be within the active accounting period.")
    const { data, error } = await adminClient().rpc(
      "perklyn_post_accounting_entry",
      {
        p_entry: {
          id: crypto.randomUUID(),
          business_id: businessId,
          owner_user_id: user.id,
          entry_date: entry.entryDate,
          entry_type: entry.entryType,
          description: entry.description,
          reference: entry.reference,
          source_type: "manual",
        },
        p_lines: entry.lines.map((line: any) => ({
          account_code: line.accountCode,
          debit_paise: line.debitPaise,
          credit_paise: line.creditPaise,
        })),
        p_replace_entry_id: replaceEntryId ?? null,
      },
    )
    if (error) throw error
    return c.json({ entry: data }, replaceEntryId ? 200 : 201)
  } catch (error: any) {
    return c.json({ error: error?.message ?? "Unable to save entry." }, 400)
  }
}

app.post(`${prefix}/billing/accounts/entries`, (c) => saveAccountingEntry(c))
app.put(`${prefix}/billing/accounts/entries/:id`, (c) =>
  saveAccountingEntry(c, c.req.param("id")),
)
app.post(`${prefix}/billing/accounts/entries/:id/void`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, user.id, "accounts")))
    return c.json({ error: accountsAccessMessage }, 403)
  const { data, error } = await adminClient()
    .from("accounting_journal_entries")
    .update({
      voided_at: new Date().toISOString(),
      void_reason: cleanText(body.reason || "Voided by owner", 160),
      updated_at: new Date().toISOString(),
    })
    .eq("id", c.req.param("id"))
    .eq("business_id", businessId)
    .eq("source_type", "manual")
    .is("voided_at", null)
    .select("id")
    .maybeSingle()
  if (error) throw error
  if (!data) return c.json({ error: "Manual entry was not found." }, 404)
  return c.json({ ok: true })
})

app.post(`${prefix}/billing/invoices`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  if (!(await checkRateLimit("billing-finalize", businessOwnerId, 120, 60 * 60 * 1000)))
    return c.json({ error: "Too many billing requests. Try again later." }, 429)
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const business = await ownedBusiness(businessId, businessOwnerId, "billing")
  if (!business) return c.json({ error: billingAccessMessage }, 403)
  const { data: settings, error: settingsError } = await adminClient()
    .from("billing_settings")
    .select("*")
    .eq("business_id", businessId)
    .maybeSingle()
  if (settingsError) throw settingsError
  if (!settings)
    return c.json(
      { error: "Complete billing settings before creating a bill." },
      409,
    )
  try {
    const code = body.couponCode ? normalizedRewardCode(body.couponCode) : ""
    if (body.couponCode && (!code || !validUuid(body.idempotencyKey))) throw new Error("Verify the coupon again before saving.")
    if (code) {
      const existing = await adminClient().from("billing_invoices").select("*")
        .eq("business_id", businessId).eq("owner_user_id", businessOwnerId).eq("idempotency_key", body.idempotencyKey).maybeSingle()
      if (existing.error) throw existing.error
      if (existing.data) {
        if (existing.data.coupon_claim_code !== code) throw new Error("Coupon does not match the saved invoice.")
        return c.json({ invoice: invoiceSummaryResponse(existing.data), pointsAwarded: Number(existing.data.points_awarded) })
      }
    }
    const coupon = code ? await checkoutCoupon(body, businessId, businessOwnerId) : null
    const quote = calculateBillingQuote(
      body.lines,
      body.cartDiscountPaise,
      settings.state_code,
      String(body.placeOfSupplyCode || settings.state_code),
      coupon,
    )
    if (body.expectedTotalPaise !== undefined && quote.totalPaise !== body.expectedTotalPaise)
      return c.json({ code: "BILL_TOTAL_CHANGED", error: `The bill wasn't created. The server calculated ₹${(quote.totalPaise / 100).toFixed(2)}. Review the bill and payment before retrying.` }, 409)
    if (coupon && body.expectedCouponDiscountPaise !== undefined && body.expectedCouponDiscountPaise !== quote.couponDiscountPaise)
      return c.json({ error: "The coupon amount changed. Verify the coupon again before saving." }, 409)
    const payments = Array.isArray(body.payments)
      ? body.payments.map((payment: any) => ({
          id: crypto.randomUUID(),
          payment_mode: String(payment.mode),
          amount_paise: normalizeMoney(payment.amountPaise),
          reference: String(payment.reference ?? "")
            .trim()
            .slice(0, 120),
        }))
      : []
    const payLater = body.payLater === true
    if (
      (!payLater && quote.totalPaise !== 0 && payments.length < 1) ||
      payments.some(
        (payment: any) =>
          !validPaymentModes.has(payment.payment_mode) ||
          payment.amount_paise <= 0,
      )
    )
      throw new Error(
        quote.totalPaise < 0
          ? "Add valid refund details."
          : "Add valid payment details.",
      )
    const upfrontPaise = payments.reduce((sum: number, payment: any) => sum + payment.amount_paise, 0)
    if (payLater && (quote.totalPaise <= upfrontPaise || quote.lines.some((line: any) => line.lineType === "return")))
      throw new Error("Pay Later requires a positive outstanding balance and no returns.")
    if (!payLater && upfrontPaise !== Math.abs(quote.totalPaise))
      throw new Error(
        quote.totalPaise < 0
          ? "Refund amounts must exactly match the return total."
          : "Payment amounts must exactly match the bill total.",
      )
    const customerPhone = String(body.customer?.phone ?? "")
    let membership: any = null
    const membershipKey = customerPhone
      ? `pending:${normalizePhone(customerPhone)}:${businessId}`
      : null
    if (membershipKey) {
      membership = await kv.get(membershipKey)
      if (!membership || membership.ownerId !== businessOwnerId)
        throw new Error(
          "The selected loyalty customer is no longer connected to this business.",
        )
    }
    const pointsAwarded = membership
      ? Math.floor(
          (Math.max(0, quote.totalPaise) *
            Number(settings.points_per_rupee)) /
            100,
        )
      : 0
    const invoiceId = crypto.randomUUID()
    const idempotencyKey = String(body.idempotencyKey || crypto.randomUUID())
    const activity = membership
      ? {
          id: `billing:${invoiceId}`,
          businessId,
          customerName: membership.customerName,
          phone: membership.phone,
          type: "issued",
          source: "billing",
          points: pointsAwarded,
          description: `POS invoice points: ${settings.invoice_prefix}`,
          occurredAt: new Date().toISOString(),
        }
      : null
    const rpcItems = quote.lines.map((line: any) => ({
      id: crypto.randomUUID(),
      catalog_item_id: line.catalogItemId ?? "",
      line_type: line.lineType,
      line_number: line.lineNumber,
      item_type: line.itemType,
      name: line.name,
      hsn_sac: line.hsnSac,
      unit: line.unit,
      quantity: line.quantity,
      unit_price_paise: line.unitPricePaise,
      price_includes_tax: line.priceIncludesTax,
      gst_rate_bps: line.gstRateBps,
      gross_before_discount_paise: line.grossBeforeDiscountPaise,
      line_discount_paise: line.lineDiscountPaise,
      allocated_cart_discount_paise: line.allocatedCartDiscountPaise,
      taxable_paise: line.taxablePaise,
      cgst_paise: line.cgstPaise,
      sgst_paise: line.sgstPaise,
      igst_paise: line.igstPaise,
      total_paise: line.totalPaise,
    }))
    const { data: result, error } = await adminClient().rpc(
      coupon ? "perklyn_finalize_coupon_invoice" : payLater ? "perklyn_finalize_split_pay_later_invoice" : "perklyn_finalize_billing_invoice",
      {
        p_business_id: businessId,
        p_owner_user_id: businessOwnerId,
        p_invoice: {
          id: invoiceId,
          idempotency_key: idempotencyKey,
          invoice_prefix: settings.invoice_prefix,
          fiscal_year: currentIndianFiscalYear(),
          customer_id: membership ? String(body.customer.id) : "",
          customer_name: membership?.customerName ?? "",
          customer_phone: membership?.phone ?? "",
          place_of_supply_code: String(
            body.placeOfSupplyCode || settings.state_code,
          ),
          subtotal_paise: quote.subtotalPaise,
          purchase_subtotal_paise: quote.purchaseSubtotalPaise,
          return_subtotal_paise: quote.returnSubtotalPaise,
          line_discount_paise: quote.lineDiscountPaise,
          cart_discount_paise: quote.cartDiscountPaise,
          taxable_paise: quote.taxablePaise,
          cgst_paise: quote.cgstPaise,
          sgst_paise: quote.sgstPaise,
          igst_paise: quote.igstPaise,
          total_paise: quote.totalPaise,
          transaction_type: quote.totalPaise < 0 ? "return" : "sale",
          points_per_rupee_snapshot: Number(settings.points_per_rupee),
          points_awarded: pointsAwarded,
          seller_snapshot: billingSettingsResponse(settings),
        },
        p_items: rpcItems,
        p_payments: payments,
        p_membership_key: membershipKey,
        p_activity: activity,
        ...(coupon ? { p_code: code, p_coupon: coupon, p_discount: quote.couponDiscountPaise, p_pay_later: payLater } : {}),
      },
    )
    if (error) throw error
    const invoice = result.invoice
    if (membership && pointsAwarded > 0 && !result.duplicate) {
      background((async () => {
        const customerLogin = await resolveCustomerUser(membership.phone)
        if (customerLogin)
          await dispatchNotification(customerLogin.userId, "customer", {
            type: "points_changed",
            category: "loyaltyActivity",
            title: `Purchase points from ${business.name}`,
            body: `${pointsAwarded.toLocaleString()} points added from invoice ${invoice.invoice_number}. New balance: ${Number(result.balance).toLocaleString()} points.`,
            businessId,
            businessName: business.name,
            data: {
              balance: Number(result.balance),
              delta: pointsAwarded,
              invoiceId,
            },
          })
      })())
    }
    return c.json(
      {
        invoice: invoiceSummaryResponse(invoice),
        balance: result.balance,
        quote,
        pointsAwarded: Number(invoice.points_awarded),
      },
      result.duplicate ? 200 : 201,
    )
  } catch (error: any) {
    return c.json(
      { error: error?.message ?? "Unable to finalize invoice." },
      400,
    )
  }
})

app.get(`${prefix}/billing/invoices`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const query = String(c.req.query("query") ?? "")
    .replace(/[%(),]/g, "")
    .trim()
  const from = c.req.query("from")
  const to = c.req.query("to")
  const hasDateRange = from !== undefined || to !== undefined
  const includePayments = hasDateRange && c.req.query("includePayments") === "true"
  const outstanding = c.req.query("payLater") === "outstanding"
  const offset = Number(c.req.query("offset") ?? 0)
  const start = Date.parse(from ?? "")
  const end = Date.parse(to ?? "")
  if (hasDateRange && (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || !Number.isSafeInteger(offset) || offset < 0))
    return c.json({ error: "Select a valid invoice date range." }, 400)
  if (outstanding && (!Number.isSafeInteger(offset) || offset < 0))
    return c.json({ error: "Invalid invoice offset." }, 400)
  let request = adminClient()
    .from("billing_invoices")
    .select(includePayments ? "*,billing_payments(payment_mode,amount_paise)" : "*")
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
  if (hasDateRange || outstanding)
    request = request.eq("owner_user_id", businessOwnerId).order("id", { ascending: false })
  if (hasDateRange)
    request = request.gte("created_at", new Date(start).toISOString()).lt("created_at", new Date(end).toISOString())
  if (outstanding)
    request = request.eq("pay_later", true).is("pay_later_paid_at", null)
  if (query)
    request = request.or(
      `invoice_number.ilike.%${query}%,customer_name.ilike.%${query}%,customer_phone.ilike.%${query}%`,
    )
  const paginated = hasDateRange || outstanding
  const { data, error } = await (paginated ? request.range(offset, offset + 100) : request.limit(100))
  if (error) throw error
  const rows = data ?? []
  return c.json({
    invoices: rows.slice(0, 100).map((row: any) => ({
      ...invoiceSummaryResponse(row),
      ...(includePayments ? {
        recordedPayments: (row.billing_payments ?? []).map((payment: any) => ({
          mode: payment.payment_mode,
          amountPaise: Number(payment.amount_paise),
        })),
      } : {}),
    })),
    ...(paginated ? { nextOffset: rows.length > 100 ? offset + 100 : null } : {}),
    ...(includePayments ? { includesPayments: true } : {}),
  })
})

app.get(`${prefix}/billing/insights/customers`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, user.id, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const { data: invoices, error: invoiceError } = await adminClient()
    .from("billing_invoices")
    .select(
      "id, customer_name, customer_phone, total_paise, points_awarded, status",
    )
    .eq("business_id", businessId)
    .neq("transaction_type", "return")
    .neq("status", "refunded")
    .not("customer_phone", "is", null)
    .order("created_at", { ascending: false })
    .limit(1000)
  if (invoiceError) throw invoiceError
  const customerInvoices = (invoices ?? []).filter(
    (invoice: any) => normalizePhone(invoice.customer_phone ?? "").length >= 7,
  )
  if (customerInvoices.length === 0) return c.json({ customers: [] })
  const invoiceIds = customerInvoices.map((invoice: any) => invoice.id)
  const productQuantity = new Map<string, number>()
  for (let index = 0; index < invoiceIds.length; index += 100) {
    const { data: items, error } = await adminClient()
      .from("billing_invoice_items")
      .select("invoice_id, quantity, item_type")
      .in("invoice_id", invoiceIds.slice(index, index + 100))
      .eq("item_type", "product")
      .eq("line_type", "purchase")
    if (error) throw error
    for (const item of items ?? [])
      productQuantity.set(
        item.invoice_id,
        (productQuantity.get(item.invoice_id) ?? 0) + Number(item.quantity ?? 0),
      )
  }
  const grouped = new Map<string, any>()
  for (const invoice of customerInvoices) {
    const key = normalizePhone(invoice.customer_phone)
    const current = grouped.get(key) ?? {
      customerName: invoice.customer_name || "Perklyn customer",
      customerPhone: invoice.customer_phone,
      productQuantity: 0,
      invoiceCount: 0,
      totalPaise: 0,
      pointsAwarded: 0,
    }
    current.productQuantity += productQuantity.get(invoice.id) ?? 0
    current.invoiceCount += 1
    current.totalPaise += Number(invoice.total_paise ?? 0)
    current.pointsAwarded += Number(invoice.points_awarded ?? 0)
    grouped.set(key, current)
  }
  return c.json({
    customers: [...grouped.values()].sort(
      (a, b) => b.productQuantity - a.productQuantity,
    ),
  })
})

app.get(`${prefix}/billing/reports/stock-movement`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.query("businessId"))
  if (actor.actorType !== "owner" || !(await ownedBusiness(businessId, actor.businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const bucket = c.req.query("bucket")
  if (bucket !== "fast" && bucket !== "slow" && bucket !== "dead")
    return c.json({ error: "Choose a stock movement report." }, 400)
  const stock = c.req.query("stock")
  const offset = Math.max(0, Math.min(1_000_000, Math.trunc(Number(c.req.query("offset")) || 0)))
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(c.req.query("limit")) || 50)))
  let custom: Record<string, string> = {}
  try {
    const input = JSON.parse(c.req.query("custom") || "{}")
    if (!input || Array.isArray(input) || typeof input !== "object" ||
      Object.keys(input).length > 12 || Object.values(input).some((value) => typeof value !== "string"))
      throw new Error("Invalid filter")
    custom = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== "")) as Record<string, string>
  } catch {
    return c.json({ error: "Invalid custom stock filters." }, 400)
  }
  if (stock === "untracked") return c.json({ rows: [], count: 0, remaining: 0 })
  const { data, error } = await adminClient().rpc("perklyn_stock_movement_snapshot", {
    p_business_id: businessId,
    p_owner_id: actor.businessOwnerId,
    p_filters: {
      query: cleanText(c.req.query("query"), 200),
      brand: cleanText(c.req.query("brand"), 80),
      design: cleanText(c.req.query("design"), 80),
      size: cleanText(c.req.query("size"), 80),
      category: cleanText(c.req.query("category"), 80),
      custom,
    },
  })
  if (error || !data) {
    console.error("Stock movement snapshot failed", { code: error?.code })
    return c.json({ error: "Unable to load stock movement. Try again." }, 503)
  }
  const rules = validStockMovementRules(data.rules) ? data.rules : defaultStockMovementRules
  const rows = (data.products as { item: any; events: StockMovementEvent[] }[]).flatMap(({ item, events }) => {
    const result = replayStockMovement(events, rules, data.today)
    if (result.balance !== Number(item.stock_quantity)) {
      console.error("Stock movement journal balance mismatch", { businessId, itemId: item.id })
    }
    return result.batches
      .filter((batch) => batch.bucket === bucket &&
        (stock !== "in" || batch.remaining > 0) && (stock !== "out" || batch.remaining === 0))
      .map((batch) => ({ ...batch, item: catalogResponse(item) }))
  })
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.length - b.id.length || a.id.localeCompare(b.id))
  return c.json({
    rows: rows.slice(offset, offset + limit),
    count: rows.length,
    remaining: rows.reduce((sum, row) => sum + Math.round(row.remaining * 1000), 0) / 1000,
  })
})

app.get(`${prefix}/billing/reports/sold`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)

  const from = c.req.query("from")
  const to = c.req.query("to")
  const fromDate = from ? new Date(from) : null
  const toDate = to ? new Date(to) : null
  if (
    (fromDate && Number.isNaN(fromDate.getTime())) ||
    (toDate && Number.isNaN(toDate.getTime()))
  ) {
    return c.json({ error: "Invalid sold report period." }, 400)
  }
  if (fromDate && toDate && fromDate >= toDate) {
    return c.json(
      { error: "The sold report From date must be before the To date." },
      400,
    )
  }

  let invoiceRequest = adminClient()
    .from("billing_invoices")
    .select("id")
    .eq("business_id", businessId)
    .neq("transaction_type", "return")
    .order("created_at", { ascending: false })
    .limit(1000)
  if (fromDate)
    invoiceRequest = invoiceRequest.gte("created_at", fromDate.toISOString())
  if (toDate)
    invoiceRequest = invoiceRequest.lt("created_at", toDate.toISOString())
  const { data: invoices, error: invoiceError } = await invoiceRequest
  if (invoiceError) throw invoiceError
  const invoiceIds = (invoices ?? []).map((invoice: any) => invoice.id)
  if (invoiceIds.length === 0) return c.json({ items: [] })

  const soldLines: any[] = []
  for (let index = 0; index < invoiceIds.length; index += 100) {
    const { data, error } = await adminClient()
      .from("billing_invoice_items")
      .select(
        "catalog_item_id,name,hsn_sac,unit,quantity,total_paise,item_type",
      )
      .in("invoice_id", invoiceIds.slice(index, index + 100))
      .eq("item_type", "product")
      .eq("line_type", "purchase")
      .not("catalog_item_id", "is", null)
    if (error) throw error
    soldLines.push(...(data ?? []))
  }

  const { data: catalogItems, error: catalogError } = await adminClient()
    .from("billing_catalog_items")
    .select("id,brand,design,size,category,sku,barcode,custom_values")
    .eq("business_id", businessId)
  if (catalogError) throw catalogError
  const catalogById = new Map<string, any>(
    (catalogItems ?? []).map((item: any) => [item.id, item]),
  )
  const aggregated = new Map<string, any>()
  soldLines.forEach((line: any) => {
    const key = line.catalog_item_id
    if (!key || !catalogById.has(key)) return
    const current = aggregated.get(key) ?? {
      id: key,
      catalogItemId: key,
      name: line.name,
      hsnSac: line.hsn_sac,
      unit: line.unit,
      quantity: 0,
      totalPaise: 0,
    }
    current.quantity += Number(line.quantity)
    current.totalPaise += Number(line.total_paise)
    aggregated.set(key, current)
  })
  const items = Array.from(aggregated.values())
    .map((item: any) => {
      const catalog = catalogById.get(item.catalogItemId)
      return {
        ...item,
        brand: catalog?.brand ?? "",
        design: catalog?.design ?? "",
        size: catalog?.size ?? "",
        category: catalog?.category ?? "",
        sku: catalog?.sku ?? "",
        barcode: catalog?.barcode ?? "",
        customValues:
          catalog?.custom_values && typeof catalog.custom_values === "object"
            ? catalog.custom_values
            : {},
      }
    })
    .sort(
      (left: any, right: any) =>
        right.quantity - left.quantity || left.name.localeCompare(right.name),
    )
  return c.json({ items })
})

app.get(`${prefix}/billing/invoices/:id`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const [invoiceResult, itemsResult, paymentsResult, creditsResult] =
    await Promise.all([
      adminClient()
        .from("billing_invoices")
        .select("*")
        .eq("id", c.req.param("id"))
        .eq("business_id", businessId)
        .single(),
      adminClient()
        .from("billing_invoice_items")
        .select("*")
        .eq("invoice_id", c.req.param("id"))
        .order("line_number"),
      adminClient()
        .from("billing_payments")
        .select("*")
        .eq("invoice_id", c.req.param("id")),
      adminClient()
        .from("billing_credit_notes")
        .select("*")
        .eq("invoice_id", c.req.param("id"))
        .order("created_at", { ascending: false }),
    ])
  if (invoiceResult.error) return c.json({ error: "Invoice not found." }, 404)
  return c.json({
    invoice: invoiceResult.data,
    items: itemsResult.data ?? [],
    payments: paymentsResult.data ?? [],
    creditNotes: creditsResult.data ?? [],
  })
})

app.post(`${prefix}/billing/invoices/:id/settle-pay-later`, async (c) => {
  if (currentWorker()) return c.json({ error: "Only the business owner can record payment." }, 403)
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const body = await c.req.json().catch(() => null)
  const businessId = Number(body?.businessId)
  const invoiceId = c.req.param("id")
  if (!Number.isSafeInteger(businessId) || businessId <= 0 || !validUuid(invoiceId) || !validPaymentModes.has(body?.mode))
    return c.json({ error: "Select an invoice and a valid payment method." }, 400)
  if (!(await ownedBusiness(businessId, user.id, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const { data, error } = await adminClient().rpc("perklyn_settle_pay_later_invoice", {
    p_business_id: businessId,
    p_owner_user_id: user.id,
    p_invoice_id: invoiceId,
    p_payment_id: crypto.randomUUID(),
    p_mode: body.mode,
    p_reference: cleanText(body.reference, 120),
  })
  if (error) throw error
  if (data?.outcome === "not_found") return c.json({ error: "Invoice not found." }, 404)
  if (data?.outcome !== "paid")
    return c.json({ error: "This invoice has no outstanding Pay Later balance." }, 409)
  return c.json({ invoice: invoiceSummaryResponse(data.invoice) })
})

app.put(`${prefix}/billing/invoices/:id`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const [invoiceResult, itemsResult] = await Promise.all([
    adminClient()
      .from("billing_invoices")
      .select("*")
      .eq("id", c.req.param("id"))
      .eq("business_id", businessId)
      .single(),
    adminClient()
      .from("billing_invoice_items")
      .select("*")
      .eq("invoice_id", c.req.param("id"))
      .order("line_number"),
  ])
  if (invoiceResult.error || !invoiceResult.data)
    return c.json({ error: "Invoice not found." }, 404)
  if (itemsResult.error) throw itemsResult.error
  if (invoiceResult.data.coupon_claim_code)
    return c.json({ error: "Coupon invoices cannot be edited. Use a return or credit note to correct the sale." }, 409)
  if (invoiceResult.data.pay_later)
    return c.json({ error: "Pay Later bills cannot be edited." }, 409)
  if (
    invoiceResult.data.transaction_type === "return" ||
    (itemsResult.data ?? []).some(
      (item: any) => item.line_type === "return",
    )
  )
    return c.json(
      { error: "Return bills cannot be edited after finalization." },
      409,
    )
  try {
    const requested = Array.isArray(body.lines) ? body.lines : []
    if (requested.length === 0)
      throw new Error("An invoice must contain at least one item.")
    if (requested.length > 100)
      throw new Error("An invoice cannot contain more than 100 items.")
    const existingById = new Map<string, any>(
      (itemsResult.data ?? []).map((item: any) => [String(item.id), item]),
    )
    const newCatalogIds = Array.from(
      new Set(
        requested
          .filter((line: any) => !existingById.has(String(line.id)))
          .map((line: any) => String(line.catalogItemId ?? ""))
          .filter(Boolean),
      ),
    )
    let catalogById = new Map<string, any>()
    if (newCatalogIds.length > 0) {
      const { data: catalogItems, error: catalogError } = await adminClient()
        .from("billing_catalog_items")
        .select("*")
        .eq("business_id", businessId)
        .eq("active", true)
        .in("id", newCatalogIds)
      if (catalogError) throw catalogError
      catalogById = new Map(
        (catalogItems ?? []).map((item: any) => [String(item.id), item]),
      )
    }
    const rawLines = requested.map((edit: any) => {
      const existing = existingById.get(String(edit.id))
      if (existing)
        return {
          id: existing.id,
          catalogItemId: existing.catalog_item_id,
          itemType: existing.item_type,
          name: existing.name,
          hsnSac: existing.hsn_sac,
          unit: existing.unit,
          quantity: Number(edit.quantity),
          unitPricePaise: normalizeMoney(edit.unitPricePaise),
          priceIncludesTax: existing.price_includes_tax,
          gstRateBps: Number(existing.gst_rate_bps),
          lineDiscountPaise: normalizeMoney(edit.lineDiscountPaise),
        }
      const catalogItem = catalogById.get(String(edit.catalogItemId ?? ""))
      if (!catalogItem)
        throw new Error(
          "A newly added catalog item is inactive or no longer available.",
        )
      return {
        id: crypto.randomUUID(),
        catalogItemId: catalogItem.id,
        itemType: catalogItem.item_type,
        name: catalogItem.name,
        hsnSac: catalogItem.hsn_sac,
        unit: catalogItem.unit,
        quantity: Number(edit.quantity),
        unitPricePaise: normalizeMoney(edit.unitPricePaise),
        priceIncludesTax: catalogItem.price_includes_tax,
        gstRateBps: Number(catalogItem.gst_rate_bps),
        lineDiscountPaise: normalizeMoney(edit.lineDiscountPaise),
      }
    })
    const invoice = invoiceResult.data
    const sellerStateCode = String(invoice.seller_snapshot?.stateCode ?? "")
    const quote = calculateBillingQuote(
      rawLines,
      body.cartDiscountPaise ?? invoice.cart_discount_paise,
      sellerStateCode,
      invoice.place_of_supply_code,
    )
    const rpcLines = quote.lines.map((line: any) => ({
      id: line.id,
      catalog_item_id: line.catalogItemId ?? null,
      line_number: line.lineNumber,
      item_type: line.itemType,
      name: line.name,
      hsn_sac: line.hsnSac,
      unit: line.unit,
      quantity: line.quantity,
      unit_price_paise: line.unitPricePaise,
      price_includes_tax: line.priceIncludesTax,
      gst_rate_bps: line.gstRateBps,
      gross_before_discount_paise: line.grossBeforeDiscountPaise,
      line_discount_paise: line.lineDiscountPaise,
      allocated_cart_discount_paise: line.allocatedCartDiscountPaise,
      taxable_paise: line.taxablePaise,
      cgst_paise: line.cgstPaise,
      sgst_paise: line.sgstPaise,
      igst_paise: line.igstPaise,
      total_paise: line.totalPaise,
    }))
    const { data, error } = await adminClient().rpc(
      "perklyn_update_billing_invoice",
      {
        p_business_id: businessId,
        p_owner_user_id: businessOwnerId,
        p_invoice_id: c.req.param("id"),
        p_lines: rpcLines,
        ...invoiceEditAmounts(quote, invoice),
      },
    )
    if (error) throw error
    return c.json({ invoice: invoiceSummaryResponse(data), quote })
  } catch (error: any) {
    return c.json({ error: error?.message ?? "Unable to update invoice." }, 400)
  }
})

app.delete(`${prefix}/billing/invoices/:id`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  if (!(await ownedBusiness(businessId, businessOwnerId, "billing")))
    return c.json({ error: billingAccessMessage }, 403)
  const { data, error } = await adminClient().rpc(
    "perklyn_delete_billing_invoice",
    {
      p_business_id: businessId,
      p_owner_user_id: businessOwnerId,
      p_invoice_id: c.req.param("id"),
    },
  )
  if (error)
    return c.json({ error: error.message || "Unable to delete invoice." }, 400)
  return c.json(data)
})

app.post(`${prefix}/billing/invoices/:id/credit-notes`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const business = await ownedBusiness(businessId, businessOwnerId, "billing")
  if (!business) return c.json({ error: billingAccessMessage }, 403)
  const { data: invoice, error: invoiceError } = await adminClient()
    .from("billing_invoices")
    .select("*")
    .eq("id", c.req.param("id"))
    .eq("business_id", businessId)
    .single()
  if (invoiceError || !invoice)
    return c.json({ error: "Invoice not found." }, 404)
  if (invoice.pay_later && !invoice.pay_later_paid_at)
    return c.json({ error: "An unpaid Pay Later bill cannot issue a refund." }, 409)
  const { data: settings } = await adminClient()
    .from("billing_settings")
    .select("*")
    .eq("business_id", businessId)
    .single()
  const { data: invoiceItems } = await adminClient()
    .from("billing_invoice_items")
    .select("*")
    .eq("invoice_id", invoice.id)
  if (
    invoice.transaction_type === "return" ||
    (invoiceItems ?? []).some((item: any) => item.line_type === "return")
  )
    return c.json(
      { error: "Mixed return bills cannot use the credit-note flow." },
      409,
    )
  const requested = Array.isArray(body.items) ? body.items : []
  if (!requested.length)
    return c.json({ error: "Select at least one item to refund." }, 400)
  try {
    const creditItems = requested.map((request: any) => {
      const original = (invoiceItems ?? []).find(
        (item: any) => item.id === request.invoiceItemId,
      )
      if (!original) throw new Error("A selected invoice item was not found.")
      const quantity = Number(request.quantity)
      if (
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        quantity > Number(original.quantity)
      )
        throw new Error(`Invalid refund quantity for ${original.name}.`)
      const ratio = quantity / Number(original.quantity)
      const part = (field: string) =>
        Math.round(Number(original[field]) * ratio)
      return {
        id: crypto.randomUUID(),
        invoice_item_id: original.id,
        quantity,
        subtotal_paise: part("gross_before_discount_paise"),
        taxable_paise: part("taxable_paise"),
        cgst_paise: part("cgst_paise"),
        sgst_paise: part("sgst_paise"),
        igst_paise: part("igst_paise"),
        total_paise: part("total_paise"),
      }
    })
    const sum = (field: string) =>
      creditItems.reduce((total: number, item: any) => total + item[field], 0)
    const totalPaise = sum("total_paise")
    const pointsRequested = invoice.customer_phone
      ? Math.floor(
          (totalPaise * Number(invoice.points_per_rupee_snapshot)) / 100,
        )
      : 0
    const creditId = crypto.randomUUID()
    const activity = invoice.customer_phone
      ? {
          id: `billing-refund:${creditId}`,
          businessId,
          customerName: invoice.customer_name,
          phone: invoice.customer_phone,
          type: "adjusted",
          source: "billing",
          points: pointsRequested,
          description: `POS refund for ${invoice.invoice_number}`,
          occurredAt: new Date().toISOString(),
        }
      : null
    const membershipKey = invoice.customer_phone
      ? `pending:${normalizePhone(invoice.customer_phone)}:${businessId}`
      : null
    const { data: result, error } = await adminClient().rpc(
      "perklyn_create_billing_credit_note",
      {
        p_business_id: businessId,
        p_owner_user_id: businessOwnerId,
        p_credit_note: {
          id: creditId,
          invoice_id: invoice.id,
          idempotency_key: String(body.idempotencyKey || crypto.randomUUID()),
          fiscal_year: currentIndianFiscalYear(),
          credit_note_prefix: settings.credit_note_prefix,
          reason: String(body.reason || "Customer refund").slice(0, 240),
          subtotal_paise: sum("subtotal_paise"),
          taxable_paise: sum("taxable_paise"),
          cgst_paise: sum("cgst_paise"),
          sgst_paise: sum("sgst_paise"),
          igst_paise: sum("igst_paise"),
          total_paise: totalPaise,
          points_reversal_requested: pointsRequested,
          refund_mode: validPaymentModes.has(body.refundMode)
            ? body.refundMode
            : "cash",
          refund_reference: String(body.refundReference ?? "").slice(0, 120),
        },
        p_items: creditItems,
        p_membership_key: membershipKey,
        p_activity: activity,
      },
    )
    if (error) throw error
    if (
      invoice.customer_phone &&
      Number(result.creditNote.points_reversed) > 0
    ) {
      const customerLogin = await resolveCustomerUser(invoice.customer_phone)
      if (customerLogin)
        background(
          dispatchNotification(customerLogin.userId, "customer", {
            type: "points_changed",
            category: "loyaltyActivity",
            title: `Refund processed by ${business.name}`,
            body: `${Number(result.creditNote.points_reversed).toLocaleString()} points reversed for invoice ${invoice.invoice_number}.`,
            businessId,
            businessName: business.name,
            data: {
              balance: Number(result.balance),
              delta: -Number(result.creditNote.points_reversed),
              invoiceId: invoice.id,
            },
          }),
        )
    }
    return c.json(
      { creditNote: result.creditNote, balance: result.balance },
      result.duplicate ? 200 : 201,
    )
  } catch (error: any) {
    return c.json(
      { error: error?.message ?? "Unable to create credit note." },
      400,
    )
  }
})

app.get(`${prefix}/business/:id`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const business = await activeBusiness(Number(c.req.param("id")))
  if (!business)
    return c.json({ error: "This business QR code is not active." }, 404)
  return c.json({ business })
})

app.post(`${prefix}/join-business`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role !== "customer")
    return c.json({ error: "Only customers can join businesses." }, 403)
  const { businessId } = await c.req.json()
  const business = await activeBusiness(Number(businessId))
  if (!business)
    return c.json({ error: "This business QR code is not active." }, 404)
  const key = `pending:${normalizePhone(profile.phone)}:${business.id}`
  let existing = await kv.get(key)
  if (!existing) {
    const joined = await writeMembership(key, {
      business,
      ownerId: business._ownerId,
      customerName: profile.name,
      phone: profile.phone,
      points: 0,
      reward: "Welcome reward",
      updatedAt: new Date().toISOString(),
    }, null, false)
    if (!joined) existing = await kv.get(key)
    if (joined && business._ownerId) {
      const ownerState = (await kv.get(`state:${business._ownerId}`)) ?? {}
      const customers = Array.isArray(ownerState.customers)
        ? ownerState.customers
        : []
      if (
        !customers.some(
          (customer: any) =>
            normalizePhone(customer.phone) === normalizePhone(profile.phone),
        )
      ) {
        ownerState.customers = [
          {
            id: Date.now(),
            name: profile.name,
            phone: profile.phone,
            points: 0,
            reward: "Welcome reward",
            joined: "Just now",
          },
          ...customers,
        ]
        await kv.set(`state:${business._ownerId}`, ownerState)
      }
    }
    await indexBusinessMember(
      Number(business.id),
      { phone: profile.phone, name: profile.name },
      user.id,
    )
    if (business._ownerId) {
      background(
        dispatchNotification(String(business._ownerId), "business", {
          type: "member_joined",
          category: "businessOperations",
          title: "New Perklyn member",
          body: `${profile.name} joined ${business.name}.`,
          businessId: Number(business.id),
          businessName: business.name,
        }),
      )
    }
  } else {
    await indexBusinessMember(
      Number(business.id),
      { phone: profile.phone, name: profile.name },
      user.id,
    )
  }
  return c.json({
    business,
    membership: existing ?? { points: 0, reward: "Welcome reward" },
  })
})

app.get(`${prefix}/nfc/card`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "nfc")))
    return c.json({ error: "You do not own this business." }, 403)
  const mapping = await kv.get(`nfc-card-business:${businessId}`)
  const card = mapping?.cardId
    ? await kv.get(`nfc-card:${mapping.cardId}`)
    : null
  if (actor.actorType === "worker")
    return c.json({ card: card?.status === "active" && card.ownerId === businessOwnerId ? {
      id: card.id, status: card.status, activatedAt: card.activatedAt,
    } : null, provision: null })
  const provisions = await kv.getByPrefix("nfc-provision:")
  await Promise.all(
    provisions
      .filter((item: any) => new Date(item.expiresAt).getTime() <= Date.now())
      .map((item: any) => kv.del(`nfc-provision:${item.id}`)),
  )
  const provision = provisions.find(
    (item: any) =>
      Number(item.businessId) === businessId &&
      item.ownerId === businessOwnerId &&
      new Date(item.expiresAt).getTime() > Date.now(),
  )
  return c.json({
    card:
      card?.status === "active"
        ? { id: card.id, status: card.status, activatedAt: card.activatedAt }
        : null,
    provision: provision
      ? {
          id: provision.id,
          writeUrl: provision.writeUrl,
          expiresAt: provision.expiresAt,
          replacing: Boolean(provision.replacingCardId),
        }
      : null,
  })
})

app.post(`${prefix}/nfc/card/provision`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const { businessId: rawBusinessId, replaceExisting = false } =
    await c.req.json()
  const businessId = Number(rawBusinessId)
  if (!(await ownedBusiness(businessId, user.id, "nfc")))
    return c.json({ error: "You do not own this business." }, 403)
  if (
    !(await checkRateLimit(
      "nfc-provision",
      `${user.id}:${businessId}`,
      5,
      60 * 60 * 1000,
    ))
  )
    return c.json(
      { error: "Too many card setup attempts. Try again later." },
      429,
    )
  const mapping = await kv.get(`nfc-card-business:${businessId}`)
  if (mapping?.cardId && !replaceExisting)
    return c.json({ error: "This business already has an NFC card." }, 409)
  const provisions = await kv.getByPrefix("nfc-provision:")
  const existing = provisions.find(
    (item: any) =>
      Number(item.businessId) === businessId &&
      item.ownerId === user.id &&
      new Date(item.expiresAt).getTime() > Date.now(),
  )
  if (existing)
    return c.json({
      provision: {
        id: existing.id,
        writeUrl: existing.writeUrl,
        expiresAt: existing.expiresAt,
        replacing: Boolean(existing.replacingCardId),
      },
    })
  const id = crypto.randomUUID()
  const pendingCardId = crypto.randomUUID()
  const rawToken = randomToken()
  const tokenHash = await hashText(rawToken)
  const createdAt = new Date().toISOString()
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString()
  const writeUrl = `https://www.perklyn.in/?nfc=${rawToken}`
  await kv.set(`nfc-provision:${id}`, {
    id,
    businessId,
    ownerId: user.id,
    pendingCardId,
    rawToken,
    tokenHash,
    writeUrl,
    replacingCardId: mapping?.cardId,
    createdAt,
    expiresAt,
  })
  return c.json(
    {
      provision: {
        id,
        writeUrl,
        expiresAt,
        replacing: Boolean(mapping?.cardId),
      },
    },
    201,
  )
})

app.delete(`${prefix}/nfc/card/provision`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const { businessId, provisionId } = await c.req.json()
  if (!(await ownedBusiness(Number(businessId), user.id, "nfc")))
    return c.json({ error: "You do not own this business." }, 403)
  const provision = await kv.get(`nfc-provision:${provisionId}`)
  if (
    provision?.ownerId === user.id &&
    Number(provision.businessId) === Number(businessId)
  )
    await kv.del(`nfc-provision:${provisionId}`)
  return c.json({ cancelled: true })
})

app.post(`${prefix}/nfc/card/activate`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const { businessId: rawBusinessId, provisionId } = await c.req.json()
  const businessId = Number(rawBusinessId)
  if (!(await ownedBusiness(businessId, user.id, "nfc")))
    return c.json({ error: "You do not own this business." }, 403)
  if (
    !(await checkRateLimit(
      "nfc-activate",
      `${user.id}:${businessId}`,
      10,
      60 * 60 * 1000,
    ))
  )
    return c.json(
      { error: "Too many activation attempts. Try again later." },
      429,
    )
  const provision = await kv.get(`nfc-provision:${provisionId}`)
  if (
    !provision ||
    provision.ownerId !== user.id ||
    Number(provision.businessId) !== businessId
  )
    return c.json({ error: "Card setup was not found." }, 404)
  if (new Date(provision.expiresAt).getTime() <= Date.now()) {
    await kv.del(`nfc-provision:${provisionId}`)
    return c.json({ error: "This card setup expired. Start again." }, 410)
  }
  const currentMapping = await kv.get(`nfc-card-business:${businessId}`)
  if (
    currentMapping?.cardId &&
    currentMapping.cardId !== provision.replacingCardId
  ) {
    return c.json(
      {
        error:
          "Another NFC card was activated for this business. Start replacement setup to change it.",
      },
      409,
    )
  }
  if (
    provision.replacingCardId &&
    currentMapping?.cardId !== provision.replacingCardId
  ) {
    return c.json(
      { error: "The active NFC card changed during setup. Start again." },
      409,
    )
  }
  const activatedAt = new Date().toISOString()
  const card = {
    id: provision.pendingCardId,
    businessId,
    ownerId: user.id,
    tokenHash: provision.tokenHash,
    status: "active",
    createdAt: provision.createdAt,
    activatedAt,
  }
  await kv.mset(
    [
      `nfc-card:${card.id}`,
      `nfc-card-token:${card.tokenHash}`,
      `nfc-active:${card.id}`,
    ],
    [
      card,
      { cardId: card.id, businessId, ownerId: user.id },
      {
        cardId: card.id,
        businessId,
        ownerId: user.id,
        status: "active",
        updatedAt: activatedAt,
      },
    ],
  )
  if (provision.replacingCardId) {
    const oldCard = await kv.get(`nfc-card:${provision.replacingCardId}`)
    const oldActive = await kv.get(`nfc-active:${provision.replacingCardId}`)
    if (oldActive?.currentIssueKey) {
      await nfcRpc("perklyn_cancel_nfc_issue", {
        p_active_key: `nfc-active:${provision.replacingCardId}`,
        p_issue_key: oldActive.currentIssueKey,
        p_owner_id: user.id,
      })
    }
    if (oldCard) {
      await kv.set(`nfc-card:${oldCard.id}`, {
        ...oldCard,
        status: "disabled",
        disabledAt: activatedAt,
        replacedByCardId: card.id,
      })
      await kv.del(`nfc-card-token:${oldCard.tokenHash}`)
    }
  }
  await kv.set(`nfc-card-business:${businessId}`, {
    businessId,
    cardId: card.id,
    ownerId: user.id,
    status: "active",
    activatedAt,
  })
  await kv.del(`nfc-provision:${provisionId}`)
  return c.json({ card: { id: card.id, status: card.status, activatedAt } })
})

const workerIssueSummary = (issue: any, sessionId: string) => issue ? {
  id: issue.workerSessionId === sessionId ? issue.id : undefined,
  status: issue.status, amount: issue.amount, expiresAt: issue.expiresAt,
  claimedAt: issue.claimedAt,
  cancellable: issue.workerSessionId === sessionId && issue.status === "pending",
} : null

app.post(`${prefix}/nfc/issues`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const amount = Number(body.amount)
  const reason = String(body.reason ?? "").trim()
  if (!(await ownedBusiness(businessId, businessOwnerId, "nfc")))
    return c.json({ error: "You do not own this business." }, 403)
  if (!Number.isInteger(amount) || amount < 1 || amount > 10_000)
    return c.json({ error: "Enter between 1 and 10,000 points." }, 400)
  if (reason.length > 100 || /[\u0000-\u001f\u007f]/.test(reason))
    return c.json({ error: "Keep the reason under 100 characters." }, 400)
  if (
    !(await checkRateLimit(
      "nfc-issue",
      `${businessOwnerId}:${businessId}`,
      30,
      60 * 60 * 1000,
    ))
  )
    return c.json(
      { error: "This business has reached its hourly NFC issue limit." },
      429,
    )
  const mapping = await kv.get(`nfc-card-business:${businessId}`)
  const card = mapping?.cardId
    ? await kv.get(`nfc-card:${mapping.cardId}`)
    : null
  if (!card || card.status !== "active" || card.ownerId !== businessOwnerId)
    return c.json({ error: "Connect an active NFC card first." }, 400)
  const id = crypto.randomUUID()
  const issue = {
    id,
    cardId: card.id,
    businessId,
    ownerId: businessOwnerId,
    amount,
    ...(actor.actorType === "worker" ? { workerSessionId: actor.actorId } : {}),
    ...(reason ? { reason } : {}),
  }
  const result = await nfcRpc("perklyn_create_nfc_issue", {
    p_active_key: `nfc-active:${card.id}`,
    p_issue_key: `nfc-issue:${id}`,
    p_issue_value: issue,
  })
  if (result?.result === "active_issue_exists")
    return c.json(
      {
        error: "An NFC issue is already active.",
        issue: actor.actorType === "worker" ? workerIssueSummary(result.issue, actor.actorId) : result.issue,
        serverNow: new Date().toISOString(),
      },
      409,
    )
  if (result?.result !== "created")
    return c.json({ error: "The NFC card is not active." }, 409)
  return c.json({ issue: actor.actorType === "worker" ? workerIssueSummary(result.issue, actor.actorId) : result.issue, serverNow: result.serverNow }, 201)
})

app.get(`${prefix}/nfc/issues/current`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "nfc")))
    return c.json({ error: "You do not own this business." }, 403)
  const mapping = await kv.get(`nfc-card-business:${businessId}`)
  const card = mapping?.cardId
    ? await kv.get(`nfc-card:${mapping.cardId}`)
    : null
  const issue = card ? await currentNfcIssue(card) : null
  if (
    actor.actorType === "owner" &&
    issue?.status === "claimed" &&
    !(await kv.get(`nfc-reconciled:${issue.id}`))
  ) {
    const membership = await kv.get(
      `pending:${normalizePhone(issue.claimedCustomerPhone)}:${businessId}`,
    )
    if (membership)
      await reconcileNfcClaim(
        issue,
        Number(membership.points ?? 0),
        Number(membership.nfcPoints ?? 0),
      )
  }
  return c.json({
    card: card
      ? { id: card.id, status: card.status, activatedAt: card.activatedAt }
      : null,
    issue: actor.actorType === "worker" ? workerIssueSummary(issue, actor.actorId) : issue,
    serverNow: new Date().toISOString(),
  })
})

app.post(`${prefix}/nfc/issues/:id/cancel`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const issue = await kv.get(`nfc-issue:${c.req.param("id")}`)
  if (
    !issue ||
    !(await ownedBusiness(Number(issue.businessId), businessOwnerId, "nfc")) ||
    issue.ownerId !== businessOwnerId ||
    (actor.actorType === "worker" && issue.workerSessionId !== actor.actorId)
  )
    return c.json({ error: "NFC issue not found." }, 404)
  const result = await nfcRpc("perklyn_cancel_nfc_issue", {
    p_active_key: `nfc-active:${issue.cardId}`,
    p_issue_key: `nfc-issue:${issue.id}`,
    p_owner_id: businessOwnerId,
  })
  if (result?.result !== "cancelled")
    return c.json(
      {
        error: `This issue is already ${result?.result ?? "closed"}.`,
        issue: actor.actorType === "worker" ? workerIssueSummary(result?.issue, actor.actorId) : result?.issue,
      },
      409,
    )
  return c.json({ issue: actor.actorType === "worker" ? workerIssueSummary(result.issue, actor.actorId) : result.issue, serverNow: result.serverNow })
})

app.post(`${prefix}/nfc/claim-preview`, async (c) => {
  const { token: rawToken = "" } = await c.req.json()
  const token = String(rawToken)
  if (!validNfcToken(token))
    return c.json({
      status: "invalid_card",
      serverNow: new Date().toISOString(),
    })
  const tokenHash = await hashText(token)
  if (!(await checkRateLimit("nfc-preview", tokenHash, 120, 15 * 60 * 1000)))
    return c.json({ error: "Too many card checks. Try again shortly." }, 429)
  const lookup = await kv.get(`nfc-card-token:${tokenHash}`)
  const card = lookup?.cardId ? await kv.get(`nfc-card:${lookup.cardId}`) : null
  if (!card || card.status !== "active")
    return c.json({
      status: "invalid_card",
      serverNow: new Date().toISOString(),
    })
  const business = await activeBusiness(Number(card.businessId), "nfc")
  if (!business || business._ownerId !== card.ownerId) return c.json({
    status: "invalid_card", serverNow: new Date().toISOString(),
  })
  const issue = await currentNfcIssue(card)
  const status = !issue
    ? "no_active_issue"
    : issue.status === "pending"
      ? "ready"
      : issue.status
  return c.json({
    status,
    businessName: business?.name ?? "Perklyn business",
    ...(issue
      ? { amount: issue.amount, issueId: issue.id, expiresAt: issue.expiresAt }
      : {}),
    serverNow: new Date().toISOString(),
  })
})

app.post(`${prefix}/nfc/claim`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user)
    return c.json(
      { error: "Sign in with a customer account to claim these points." },
      401,
    )
  const profile =
    (await kv.get(`profile:${user.id}`)) ?? user.user_metadata ?? {}
  if (profile.role !== "customer")
    return c.json(
      { error: "A customer account is required to claim NFC points." },
      403,
    )
  const { token: rawToken = "" } = await c.req.json()
  const token = String(rawToken)
  if (!validNfcToken(token))
    return c.json({ error: "This NFC card is not valid." }, 400)
  const tokenHash = await hashText(token)
  if (
    !(await checkRateLimit("nfc-claim-user", user.id, 10, 5 * 60 * 1000)) ||
    !(await checkRateLimit("nfc-claim-token", tokenHash, 20, 5 * 60 * 1000))
  )
    return c.json({ error: "Too many claim attempts. Try again shortly." }, 429)
  const lookup = await kv.get(`nfc-card-token:${tokenHash}`)
  const card = lookup?.cardId ? await kv.get(`nfc-card:${lookup.cardId}`) : null
  const active = card ? await kv.get(`nfc-active:${card.id}`) : null
  if (!card || card.status !== "active" || !active?.currentIssueKey)
    return c.json({ error: "No points are ready on this card." }, 409)
  const business = await activeBusiness(Number(card.businessId), "nfc")
  if (!business || business._ownerId !== card.ownerId)
    return c.json({ error: "This NFC card is no longer connected." }, 409)
  const membershipKey = `pending:${normalizePhone(profile.phone)}:${card.businessId}`
  const seed = {
    business,
    ownerId: card.ownerId,
    customerName: profile.name,
    phone: profile.phone,
    points: 0,
    nfcPoints: 0,
    reward: "Welcome reward",
  }
  const result = await nfcRpc("perklyn_claim_nfc_issue", {
    p_active_key: `nfc-active:${card.id}`,
    p_issue_key: active.currentIssueKey,
    p_membership_key: membershipKey,
    p_membership_seed: seed,
    p_claimant_user_id: user.id,
  })
  if (result?.result !== "claimed")
    return c.json(
      {
        error:
          result?.result === "expired"
            ? "This point issue has expired."
            : result?.result === "claimed"
              ? "These points were already claimed."
              : "These points are no longer available.",
        status: result?.result,
      },
      409,
    )
  await reconcileNfcClaim(
    result.issue,
    Number(result.balance),
    Number(result.nfcPoints),
  )
  if (!(await kv.get(`nfc-notified:${result.issue.id}`))) {
    await kv.set(`nfc-notified:${result.issue.id}`, {
      createdAt: new Date().toISOString(),
    })
    background(
      Promise.all([
        dispatchNotification(user.id, "customer", {
          type: "points_changed",
          category: "loyaltyActivity",
          title: `NFC points added at ${business.name}`,
          body: `${result.issue.amount.toLocaleString()} points added. New balance: ${Number(result.balance).toLocaleString()} points.`,
          businessId: Number(card.businessId),
          businessName: business.name,
          data: {
            balance: Number(result.balance),
            delta: Number(result.issue.amount),
            source: "nfc",
          },
        }),
        dispatchNotification(String(card.ownerId), "business", {
          type: "nfc_points_claimed",
          category: "businessOperations",
          title: "NFC points claimed",
          body: `${profile.name} claimed ${Number(result.issue.amount).toLocaleString()} NFC points.`,
          businessId: Number(card.businessId),
          businessName: business.name,
        }),
      ]),
    )
  }
  const { _ownerId, ...businessSummary } = business
  return c.json({
    business: businessSummary,
    amount: Number(result.issue.amount),
    balance: Number(result.balance),
    nfcPoints: Number(result.nfcPoints),
    membershipCreated: Boolean(result.membershipCreated),
  })
})

app.get(`${prefix}/rfid/cards`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.query("businessId"))
  if (!(await ownedBusiness(businessId, businessOwnerId, "rfid")))
    return c.json({ error: "You do not own this business." }, 403)
  const cards = await kv.getByPrefix(`rfid-card:${businessId}:`)
  return c.json({
    cards: cards
      .filter((card: any) => card.ownerId === businessOwnerId)
      .sort((a: any, b: any) =>
        String(b.activatedAt).localeCompare(String(a.activatedAt)),
      )
      .map(({ identifierHash, phone, _key, ...card }: any) => ({
        ...card,
        maskedPhone: maskPhone(phone ?? ""),
      })),
  })
})

app.get(`${prefix}/rfid/customers`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.query("businessId"))
  const query = String(c.req.query("query") ?? "")
    .trim()
    .toLowerCase()
  if (!(await ownedBusiness(businessId, user.id, "rfid")))
    return c.json({ error: "You do not own this business." }, 403)
  if (!query) return c.json({ customers: [] })
  const state = (await kv.get(`state:${user.id}`)) ?? {}
  const customers = (state.customers ?? [])
    .filter((customer: any) =>
      `${customer.id} ${customer.name} ${customer.phone}`
        .toLowerCase()
        .includes(query),
    )
    .slice(0, 20)
  const verified = []
  for (const customer of customers) {
    const membership = await kv.get(
      `pending:${normalizePhone(customer.phone)}:${businessId}`,
    )
    if (membership?.ownerId === user.id)
      verified.push({ ...customer, points: Number(membership.points ?? 0) })
  }
  return c.json({ customers: verified })
})

app.post(`${prefix}/rfid/cards/activate`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const identifier = String(body.cardIdentifier ?? "")
    .trim()
    .toUpperCase()
  const customerId = String(body.customerId ?? "")
  const replaceCardId = String(body.replaceCardId ?? "")
  if (!(await ownedBusiness(businessId, user.id, "rfid")))
    return c.json({ error: "You do not own this business." }, 403)
  if (!validRfidIdentifier(identifier))
    return c.json(
      { error: "The reader returned an invalid card identifier." },
      400,
    )
  if (
    !(await checkRateLimit(
      "rfid-activate",
      `${user.id}:${businessId}`,
      40,
      60 * 60 * 1000,
    ))
  )
    return c.json({ error: "Too many card activation attempts." }, 429)
  const state = (await kv.get(`state:${user.id}`)) ?? {}
  const customer = (state.customers ?? []).find(
    (item: any) => String(item.id) === customerId,
  )
  if (!customer)
    return c.json(
      { error: "Select an existing customer from this business." },
      404,
    )
  const membership = await kv.get(
    `pending:${normalizePhone(customer.phone)}:${businessId}`,
  )
  if (!membership || membership.ownerId !== user.id)
    return c.json(
      { error: "This customer does not belong to the current business." },
      403,
    )
  const key = await rfidCardKey(businessId, identifier)
  const registryKey = await rfidRegistryKey(identifier)
  const now = new Date().toISOString()
  const card = {
    id: crypto.randomUUID(),
    businessId,
    ownerId: user.id,
    customerId,
    customerName: customer.name,
    phone: customer.phone,
    identifierHash: key.split(":").at(-1),
    maskedIdentifier: maskRfidIdentifier(identifier),
    status: "active",
    activatedAt: now,
    lastScannedAt: null,
  }
  let replacement: any = null
  if (replaceCardId) {
    const allCards = await kv.getByPrefix(`rfid-card:${businessId}:`)
    replacement = allCards.find(
      (item: any) => item.id === replaceCardId && item.ownerId === user.id,
    )
    if (
      !replacement ||
      String(replacement.customerId) !== customerId ||
      replacement.status !== "active"
    ) {
      return c.json(
        { error: "The active replacement card does not match this customer." },
        400,
      )
    }
  }
  let result: any
  try {
    result = await nfcRpc("perklyn_activate_rfid_card", {
      p_card_key: key,
      p_registry_key: registryKey,
      p_card_value: card,
      p_customer_id: customerId,
      p_owner_id: user.id,
      p_business_id: businessId,
      p_replaced_card_key: replacement
        ? `rfid-card:${businessId}:${replacement.identifierHash}`
        : null,
      p_replaced_registry_key: replacement
        ? `rfid-identifier:${replacement.identifierHash}`
        : null,
    })
  } catch (error: any) {
    const detail = String(error?.message ?? "")
    if (
      detail.includes("perklyn_activate_rfid_card") ||
      detail.includes("schema cache") ||
      detail.includes("function")
    ) {
      return c.json(
        {
          error:
            "RFID database setup is incomplete. Apply migration 20260312000000_global_rfid_uniqueness.sql in Supabase, then redeploy the Edge Function.",
        },
        503,
      )
    }
    return c.json(
      {
        error: "Unable to activate this RFID card.",
      },
      500,
    )
  }
  if (result?.result === "already_linked") {
    return c.json(
      {
        error:
          "This RFID card is already issued to another business or customer. It must be replaced by its current business before it can be issued again.",
        conflict: {
          cardId: result.card?.id,
          customerName: result.card?.customerName,
          maskedIdentifier: result.card?.maskedIdentifier,
          status: result.card?.status,
        },
      },
      409,
    )
  }
  if (result?.result === "already_active")
    return c.json(
      {
        error: "This card is already active for the selected customer.",
        card: result.card,
      },
      409,
    )
  if (result?.result === "invalid_replacement")
    return c.json(
      {
        error: "The card being replaced is no longer active for this customer.",
      },
      409,
    )
  return c.json(
    { card: result.card, message: "Loyalty card activated successfully." },
    201,
  )
})

app.post(`${prefix}/rfid/cards/scan`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const { businessId: rawBusinessId, cardIdentifier: rawIdentifier } =
    await c.req.json()
  const businessId = Number(rawBusinessId)
  const identifier = String(rawIdentifier ?? "")
    .trim()
    .toUpperCase()
  const business = await ownedBusiness(businessId, businessOwnerId, "rfid")
  if (!business) return c.json({ error: "You do not own this business." }, 403)
  if (!validRfidIdentifier(identifier))
    return c.json(
      {
        status: "scan_failed",
        error: "The reader returned an invalid card identifier.",
      },
      400,
    )
  if (
    !(await checkRateLimit(
      "rfid-scan",
      `${businessOwnerId}:${businessId}`,
      240,
      60 * 60 * 1000,
    ))
  )
    return c.json({ error: "Too many card scans. Wait a moment." }, 429)
  const key = await rfidCardKey(businessId, identifier)
  const card = await kv.get(key)
  if (!card || card.ownerId !== businessOwnerId)
    return c.json(
      {
        status: "not_registered",
        error: "This card is not registered to this business.",
      },
      404,
    )
  if (card.status !== "active")
    return c.json(
      {
        status: card.status,
        error: `This card is ${card.status} and cannot be used.`,
      },
      409,
    )
  const membership = await kv.get(
    `pending:${normalizePhone(card.phone)}:${businessId}`,
  )
  if (!membership || membership.ownerId !== businessOwnerId)
    return c.json(
      {
        status: "customer_lookup_failed",
        error: "The linked customer membership could not be verified.",
      },
      409,
    )
  const scannedAt = new Date().toISOString()
  if (actor.actorType === "worker") {
    const { error } = await adminClient().from("kv_store_3a123995").update({ value: { ...card, lastScannedAt: scannedAt } })
      .eq("key", key).eq("value", JSON.stringify(card)).select("key").single()
    if (error) return c.json({ error: "The card changed. Scan it again." }, 409)
  } else await kv.set(key, { ...card, lastScannedAt: scannedAt })
  const ownerState = (await kv.get(`state:${businessOwnerId}`)) ?? {}
  const lastTransaction = (ownerState.activities ?? []).find(
    (activity: any) =>
      Number(activity.businessId) === businessId &&
      normalizePhone(activity.phone) === normalizePhone(card.phone),
  )
  return c.json({
    status: "detected",
    card: {
      id: card.id,
      maskedIdentifier: card.maskedIdentifier,
      status: card.status,
      lastScannedAt: scannedAt,
    },
    customer: {
      id: card.customerId,
      name: card.customerName,
      maskedPhone: maskPhone(card.phone),
      points: Number(membership.points ?? 0),
    },
    rewards: (business.rewards ?? []).filter((reward: any) => !reward.coupon).map((reward: any) => ({
      ...reward,
      available: reward.active !== false,
    })),
    lastTransaction: actor.actorType === "worker" ? null : lastTransaction ?? null,
  })
})

app.post(`${prefix}/rfid/cards/:id/block`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const { businessId: rawBusinessId } = await c.req.json()
  const businessId = Number(rawBusinessId)
  if (!(await ownedBusiness(businessId, user.id, "rfid")))
    return c.json({ error: "You do not own this business." }, 403)
  const cards = await kv.getByPrefix(`rfid-card:${businessId}:`)
  const card = cards.find(
    (item: any) => item.id === c.req.param("id") && item.ownerId === user.id,
  )
  if (!card) return c.json({ error: "RFID card not found." }, 404)
  if (card.status !== "active")
    return c.json({ error: `This card is already ${card.status}.` }, 409)
  const blocked = {
    ...card,
    status: "blocked",
    blockedAt: new Date().toISOString(),
  }
  await kv.set(`rfid-card:${businessId}:${card.identifierHash}`, blocked)
  return c.json({ card: blocked })
})

app.post(`${prefix}/rfid/transactions/add`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const points = Number(body.points)
  const operationId = String(body.operationId ?? "")
  const business = await ownedBusiness(businessId, businessOwnerId, "rfid")
  if (!business) return c.json({ error: "You do not own this business." }, 403)
  if (
    !(await checkRateLimit(
      "rfid-transaction",
      `${businessOwnerId}:${businessId}`,
      120,
      60 * 1000,
    ))
  )
    return c.json({ error: "Too many RFID transactions. Wait a moment." }, 429)
  if (!Number.isInteger(points) || points < 1 || points > 1_000_000)
    return c.json({ error: "Enter a valid positive number of points." }, 400)
  if (!/^[0-9a-f-]{36}$/i.test(operationId))
    return c.json({ error: "Invalid transaction request." }, 400)
  const cards = await kv.getByPrefix(`rfid-card:${businessId}:`)
  const card = cards.find(
    (item: any) => item.id === body.cardId && item.ownerId === businessOwnerId,
  )
  if (!card || card.status !== "active")
    return c.json({ error: "Scan an active card before adding points." }, 409)
  const transaction = {
    id: `rfid:${operationId}`,
    businessId,
    customerName: card.customerName,
    phone: card.phone,
    type: "issued",
    source: "rfid",
    points,
    delta: points,
    purchaseAmount: body.purchaseAmount ? Number(body.purchaseAmount) : null,
    description:
      String(body.note ?? "")
        .trim()
        .slice(0, 180) || "Points added by RFID card",
    cardId: card.id,
    occurredAt: new Date().toISOString(),
  }
  const result = await nfcRpc("perklyn_rfid_points_transaction", {
    p_membership_key: `pending:${normalizePhone(card.phone)}:${businessId}`,
    p_transaction_key: `rfid-transaction:${businessId}:${operationId}`,
    p_delta: points,
    p_transaction_value: transaction,
  })
  if (!["completed", "duplicate"].includes(result?.result))
    return c.json({ error: "Unable to update this customer balance." }, 409)
  await reconcileRfidTransaction(
    card,
    result.transaction,
    Number(result.balance),
  )
  const customerLogin = await resolveCustomerUser(card.phone)
  if (customerLogin && result.result === "completed")
    background(
      dispatchNotification(customerLogin.userId, "customer", {
        type: "points_changed",
        category: "loyaltyActivity",
        title: `Points added at ${business.name}`,
        body: `${points.toLocaleString()} points added by loyalty card. New balance: ${Number(result.balance).toLocaleString()} points.`,
        businessId,
        businessName: business.name,
        data: {
          balance: Number(result.balance),
          delta: points,
          source: "rfid",
        },
      }),
    )
  return c.json({
    balance: Number(result.balance),
    transaction: result.transaction,
  })
})

app.post(`${prefix}/rfid/transactions/redeem`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const operationId = String(body.operationId ?? "")
  const business = await ownedBusiness(businessId, businessOwnerId, "rfid")
  if (!business) return c.json({ error: "You do not own this business." }, 403)
  if (
    !(await checkRateLimit(
      "rfid-transaction",
      `${businessOwnerId}:${businessId}`,
      120,
      60 * 1000,
    ))
  )
    return c.json({ error: "Too many RFID transactions. Wait a moment." }, 429)
  if (!/^[0-9a-f-]{36}$/i.test(operationId))
    return c.json({ error: "Invalid redemption request." }, 400)
  const reward = (business.rewards ?? []).find(
    (item: any) => String(item.id) === String(body.rewardId),
  )
  if (!reward || reward.active === false || reward.coupon)
    return c.json({ error: "This reward is inactive or unavailable." }, 409)
  const cost = Number(reward.points)
  if (!Number.isInteger(cost) || cost < 1)
    return c.json({ error: "This reward has an invalid point cost." }, 409)
  const cards = await kv.getByPrefix(`rfid-card:${businessId}:`)
  const card = cards.find(
    (item: any) => item.id === body.cardId && item.ownerId === businessOwnerId,
  )
  if (!card || card.status !== "active")
    return c.json(
      { error: "Scan an active card before redeeming a reward." },
      409,
    )
  const transaction = {
    id: `rfid:${operationId}`,
    businessId,
    customerName: card.customerName,
    phone: card.phone,
    type: "claimed",
    source: "rfid",
    points: cost,
    delta: -cost,
    rewardId: reward.id,
    rewardTitle: reward.title,
    description: `RFID reward redeemed: ${reward.title}`,
    cardId: card.id,
    occurredAt: new Date().toISOString(),
  }
  const result = await nfcRpc("perklyn_rfid_points_transaction", {
    p_membership_key: `pending:${normalizePhone(card.phone)}:${businessId}`,
    p_transaction_key: `rfid-transaction:${businessId}:${operationId}`,
    p_delta: -cost,
    p_transaction_value: transaction,
  })
  if (result?.result === "insufficient_points")
    return c.json(
      {
        error: `This customer needs ${cost - Number(result.balance)} more points.`,
      },
      409,
    )
  if (!["completed", "duplicate"].includes(result?.result))
    return c.json({ error: "Unable to redeem this reward." }, 409)
  await reconcileRfidTransaction(
    card,
    result.transaction,
    Number(result.balance),
  )
  return c.json({
    balance: Number(result.balance),
    transaction: result.transaction,
    reward: { id: reward.id, title: reward.title, points: cost },
  })
})

app.get(`${prefix}/claim-capabilities`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  return c.json({ verificationCodes: true, discountCoupons: true, expiresInHours: 24 })
})

app.post(`${prefix}/reward-delivery`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role !== "customer") return c.json({ error: "Only customers can request delivery." }, 403)
  if (!(await checkRateLimit("delivery-claim", user.id, 20, 60_000)))
    return c.json({ error: "Too many requests. Wait a moment and try again." }, 429)
  const body = await c.req.json().catch(() => null)
  const businessId = Number(body?.businessId)
  const rewardId = Number(body?.rewardId)
  const expectedPoints = Number(body?.expectedPoints)
  const text = (value: unknown, limit: number) =>
    typeof value === "string" && value.length <= limit ? cleanText(value, limit) : ""
  const name = text(body?.name, 120)
  const phone = text(body?.phone, 32)
  const address = text(body?.address, 500)
  const notes = text(body?.notes, 500)
  const memberPhone = normalizePhone(String(profile.phone ?? ""))
  if (!Number.isSafeInteger(businessId) || businessId <= 0 || !Number.isSafeInteger(rewardId) || rewardId <= 0 ||
      !Number.isInteger(expectedPoints) || expectedPoints <= 0 || expectedPoints > 2147483647 ||
      !validUuid(body?.requestKey) || !memberPhone || !name || !address ||
      !/^[+\d\s().-]+$/.test(phone) || !/^\d{7,15}$/.test(normalizePhone(phone)) ||
      (body?.notes != null && (typeof body.notes !== "string" || body.notes.length > 500)))
    return c.json({ error: "Enter a name, valid phone number, and delivery address. Notes are optional (up to 500 characters)." }, 400)
  const db = adminClient()
  if (!(await activeBusiness(businessId))) {
    const { data: prior } = await db.from("reward_delivery_requests").select("id")
      .eq("customer_id", user.id).eq("request_key", body.requestKey).eq("business_id", businessId).maybeSingle()
    if (!prior) return c.json({ error: "This business isn’t accepting delivery requests." }, 409)
  }
  const { data, error } = await db.rpc("perklyn_request_reward_delivery", {
    p_customer: user.id, p_member_phone: memberPhone, p_business: businessId, p_reward: rewardId, p_expected_points: expectedPoints,
    p_request: body.requestKey, p_name: name, p_phone: phone, p_address: address, p_notes: notes,
  })
  if (error) {
    if (error.message === "delivery_not_a_member") return c.json({ error: "You aren’t connected to this business." }, 403)
    if (error.message === "delivery_not_available") return c.json({ error: "This reward is no longer available for delivery." }, 409)
    if (error.message === "delivery_insufficient_points") return c.json({ error: "You don’t have enough points for this reward." }, 409)
    if (error.message === "delivery_points_changed") return c.json({ error: "The reward’s point cost changed. Close this form and reopen it to review the new cost." }, 409)
    if (error.message === "delivery_request_mismatch") return c.json({ error: "This request was already used for another reward." }, 409)
    console.error("Reward delivery request failed", error.code)
    return c.json({ error: "Unable to confirm delivery. Retry in this form to avoid submitting twice." }, 503)
  }
  return c.json(data)
})

app.get(`${prefix}/reward-delivery/history/:id`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const businessId = Number(c.req.param("id"))
  if (!Number.isSafeInteger(businessId) || businessId <= 0) return c.json({ error: "Invalid business." }, 400)
  const { data, error } = await adminClient().from("reward_delivery_requests")
    .select("id,reward_title,points,created_at,status,resolved_at")
    .eq("customer_id", user.id).eq("business_id", businessId).order("created_at", { ascending: false }).limit(50)
  if (error) return c.json({ error: "Unable to load delivery history." }, 503)
  return c.json({ requests: data })
})

app.get(`${prefix}/business/:id/reward-deliveries`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.param("id"))
  if (!Number.isSafeInteger(businessId) || businessId <= 0 || !(await ownedBusiness(businessId, businessOwnerId, "loyalty")))
    return c.json({ error: "You can only view delivery requests for your own active business." }, 403)
  const db = adminClient()
  if (c.req.query("unread") === "1") {
    const { count, error } = await db.from("reward_delivery_requests").select("id", { count: "exact", head: true })
      .eq("owner_id", businessOwnerId).eq("business_id", businessId).is("viewed_at", null)
    if (error) return c.json({ error: "Unable to load delivery notifications." }, 503)
    return c.json({ unread: count ?? 0 })
  }
  const offset = Number(c.req.query("offset") ?? 0)
  if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "Invalid page." }, 400)
  const { data, error } = await db.from("reward_delivery_requests")
    .select("id,reward_title,points,recipient_name,phone,address,notes,created_at,viewed_at,status,resolved_at")
    .eq("owner_id", businessOwnerId).eq("business_id", businessId)
    .order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + 24)
  if (error) return c.json({ error: "Unable to load delivery requests." }, 503)
  return c.json({ requests: data })
})

app.post(`${prefix}/business/:id/reward-deliveries/viewed`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.param("id"))
  if (!Number.isSafeInteger(businessId) || businessId <= 0 || !(await ownedBusiness(businessId, businessOwnerId, "loyalty")))
    return c.json({ error: "You can only update your own business’s delivery requests." }, 403)
  const body = await c.req.json().catch(() => null)
  const ids = body?.ids
  if (!Array.isArray(ids) || !ids.length || ids.length > 25 || !ids.every(validUuid))
    return c.json({ error: "Select valid delivery requests." }, 400)
  const { error } = await adminClient().from("reward_delivery_requests").update({ viewed_at: new Date().toISOString() })
    .eq("owner_id", businessOwnerId).eq("business_id", businessId).is("viewed_at", null).in("id", ids)
  if (error) return c.json({ error: "Unable to clear delivery notifications." }, 503)
  return c.json({ viewed: true })
})

app.post(`${prefix}/business/:id/reward-deliveries/:requestId/resolve`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const { businessOwnerId } = actor
  const businessId = Number(c.req.param("id"))
  const requestId = c.req.param("requestId")
  const body = await c.req.json().catch(() => null)
  if (!Number.isSafeInteger(businessId) || businessId <= 0 || !validUuid(requestId) ||
      (body?.action !== "refund" && body?.action !== "send"))
    return c.json({ error: "Select a valid delivery action." }, 400)
  if (!(await ownedBusiness(businessId, businessOwnerId, "loyalty")))
    return c.json({ error: "You can only update deliveries for your own active business." }, 403)
  const { data, error } = await adminClient().rpc("perklyn_resolve_reward_delivery", {
    p_owner: businessOwnerId, p_business: businessId, p_id: requestId, p_action: body.action,
  })
  if (error) {
    if (error.message === "delivery_not_found") return c.json({ error: "Delivery request not found." }, 404)
    if (error.message === "delivery_wallet_not_verified")
      return c.json({ error: "We couldn’t verify the original points wallet. This request is still pending. Contact Perklyn support before returning points manually." }, 409)
    console.error("Reward delivery resolution failed", error.code)
    return c.json({ error: "We couldn’t confirm this action. Retry the same action to check the result." }, 503)
  }
  const { id, status, resolved_at, balance, applied, conflict, notice } = data
  const request = { id, status, resolved_at, balance }
  if (conflict) return c.json({ error: "This request was already resolved. Its current status is shown below.", request }, 409)
  if (applied && notice) {
    const customerId = String(notice.userId)
    background(trimInboxNotifications(customerId))
    background((async () => {
      const preferences = await getNotificationPreferences(customerId, "customer")
      if (preferences.pushEnabled && preferences.loyaltyActivity) await sendPushesToUser(customerId, notice)
    })())
  }
  return c.json({ request })
})

const normalizedRewardCode = (value: unknown) => {
  const code = String(value ?? "").trim().toUpperCase()
  return /^[A-F0-9]{8}$/.test(code) ? code : ""
}
const checkoutCoupon = async (body: any, businessId: number, ownerId: string) => {
  const code = normalizedRewardCode(body.couponCode)
  const claim = code ? await kv.get(`claim:${code}`) : null
  if (!claim || Number(claim.businessId) !== businessId || claim.ownerId !== ownerId)
    throw new Error("This coupon is not valid for this business.")
  if (claim.status === "verified") throw new Error("This coupon has already been used.")
  if (claim.status !== "pending" || !(Date.parse(claim.expiresAt) > Date.now())) throw new Error("This coupon has expired.")
  const coupon = readRewardCoupon(claim.coupon)
  if (!coupon) throw new Error("This claim is not a discount coupon.")
  const phone = normalizePhone(String(body.customer?.phone ?? ""))
  if (!phone || phone !== normalizePhone(String(claim.phone ?? "")))
    throw new Error("Select the loyalty customer who claimed this coupon.")
  const membership = await kv.get(`pending:${phone}:${businessId}`)
  if (membership?.ownerId !== ownerId)
    throw new Error("The selected loyalty customer is no longer connected to this business.")
  return coupon
}

app.post(`${prefix}/claim-reward`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role !== "customer")
    return c.json({ error: "Only customers can claim rewards." }, 403)
  if (!(await checkRateLimit("claim", user.id, 20, 60 * 1000)))
    return c.json(
      { error: "Too many claim attempts. Wait a moment and try again." },
      429,
    )
  const body = await c.req.json()
  const businessId = Number(body.businessId)
  const rewardId = Number(body.rewardId)
  if (!Number.isSafeInteger(businessId) || businessId <= 0 || !Number.isSafeInteger(rewardId) || rewardId <= 0)
    return c.json({ error: "Invalid reward selection." }, 400)
  const membershipKey = `pending:${normalizePhone(profile.phone)}:${businessId}`
  const membership = await kv.get(membershipKey)
  if (!membership)
    return c.json({ error: "You are not connected to this business." }, 404)
  const business = await activeBusiness(Number(businessId))
  const reward = business?.rewards?.find(
    (item: any) => String(item.id) === String(rewardId),
  )
  if (!reward || reward.active === false || membership.ownerId !== business._ownerId)
    return c.json({ error: "This reward is no longer available." }, 404)
  const title = String(reward.title)
  let coupon
  try { coupon = readRewardCoupon(reward.coupon) }
  catch { return c.json({ error: "This reward has an invalid coupon configuration." }, 409) }
  if (coupon && !(await activeBusiness(Number(businessId), "billing")))
    return c.json({ error: "Coupon checkout is not available for this business." }, 409)
  const points = Number(reward.points)
  if (!Number.isFinite(points) || points <= 0 || membership.points < points)
    return c.json({ error: "You do not have enough points." }, 400)
  const nextMembership = { ...membership, points: membership.points - points, updatedAt: new Date().toISOString() }
  const claimCode = crypto
    .randomUUID()
    .replace(/-/g, "")
    .slice(0, 8)
    .toUpperCase()
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  const claim = {
    code: claimCode,
    businessId,
    ownerId: membership.ownerId,
    customerName: profile.name,
    phone: profile.phone,
    rewardId,
    title,
    points,
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt,
    ...(coupon ? { coupon } : {}),
  }
  const { data: updated, error: updateError } = await adminClient().rpc("perklyn_issue_reward_claim", {
    p_membership: membershipKey, p_expected: membership, p_updated: nextMembership,
    p_key: `claim:${claimCode}`, p_claim: claim,
  })
  if (updateError) return c.json({ error: "Unable to issue the claim code. Try again shortly." }, 503)
  if (!updated) return c.json({ error: "Your points balance changed. Try again." }, 409)
  membership.points = nextMembership.points
  if (membership.ownerId) {
    const ownerState = (await kv.get(`state:${membership.ownerId}`)) ?? {}
    ownerState.customers = (ownerState.customers ?? []).map((customer: any) =>
      normalizePhone(customer.phone) === normalizePhone(profile.phone)
        ? { ...customer, points: membership.points }
        : customer,
    )
    ownerState.activities = [
      {
        id: Date.now(),
        businessId,
        customerName: profile.name,
        phone: profile.phone,
        type: "claimed",
        points,
        description: `Reward claimed: ${title}`,
        occurredAt: new Date().toISOString(),
      },
      ...(ownerState.activities ?? []),
    ]
    await kv.set(`state:${membership.ownerId}`, ownerState).catch(() => {
      console.error("Unable to refresh owner activity after issuing a reward claim")
    })
    background(
      dispatchNotification(String(membership.ownerId), "business", {
        type: "reward_claimed",
        category: "businessOperations",
        title: "Reward claim ready",
        body: `${profile.name} claimed ${title}. Open Perklyn to verify it in store.`,
        businessId: Number(businessId),
        businessName: business?.name,
        claimCode,
        data: { rewardTitle: title, points },
      }),
    )
  }
  return c.json({ balance: membership.points, rewardId, claimCode, expiresAt, coupon })
})

app.post(`${prefix}/billing/verify-claim`, async (c) => {
  const actor = await businessOperationActor(c)
  if (!actor) return c.json({ error: "Unauthorized" }, 401)
  const body = await c.req.json()
  const id = Number(body.businessId)
  if (!(await ownedBusiness(id, actor.businessOwnerId, "billing"))) return c.json({ error: billingAccessMessage }, 403)
  if (!(await checkRateLimit("billing-reward-code", String(id), 30, 60_000)))
    return c.json({ error: "Too many code checks. Try again shortly." }, 429)
  const code = normalizedRewardCode(body.code)
  if (!code) return c.json({ error: "Enter the 8-character claim code." }, 400)
  const claim = await kv.get(`claim:${code}`)
  if (!claim || claim.ownerId !== actor.businessOwnerId || Number(claim.businessId) !== id)
    return c.json({ error: "This claim code is not valid for this business." }, 404)
  if (claim.status === "verified") return c.json({ error: "This claim code has already been used." }, 409)
  if (claim.status !== "pending" || !(Date.parse(claim.expiresAt) > Date.now()))
    return c.json({ error: "This claim code has expired." }, 410)
  if (claim.coupon) {
    if (body.couponAlreadyApplied === true)
      return c.json({ error: "Only one coupon can be applied. Remove the current coupon before verifying another." }, 409)
    try {
      const coupon = await checkoutCoupon({ ...body, couponCode: code }, id, actor.businessOwnerId)
      const quote = calculateBillingQuote(body.lines, body.cartDiscountPaise, "", "", coupon)
      return c.json({ kind: "coupon", code, coupon, couponDiscountPaise: quote.couponDiscountPaise })
    } catch (error: any) { return c.json({ error: error.message }, 400) }
  }
  const saved = await markOrdinaryClaimVerified(code, claim, actor.businessOwnerId)
  if (!saved) return c.json({ error: "This claim code has expired or already been used." }, 409)
  return c.json({ kind: "ordinary" })
})

app.post(`${prefix}/verify-claim`, async (c) => {
  const user = await authenticatedUser(c)
  if (!user) return c.json({ error: "Unauthorized" }, 401)
  const profile = await kv.get(`profile:${user.id}`)
  if (profile?.role !== "business")
    return c.json(
      { error: "Only business owners can verify claim codes." },
      403,
    )
  if (!(await checkRateLimit("verify", user.id, 10, 5 * 60 * 1000)))
    return c.json(
      { error: "Too many verification attempts. Try again in a few minutes." },
      429,
    )
  const { code } = await c.req.json()
  const normalizedCode = String(code ?? "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase()
  if (!normalizedCode) return c.json({ error: "Enter a claim code." }, 400)
  const claim = await kv.get(`claim:${normalizedCode}`)
  if (!claim || claim.ownerId !== user.id)
    return c.json(
      { error: "This claim code is not valid for your business." },
      404,
    )
  if (claim.status === "verified")
    return c.json({ error: "This claim code has already been verified." }, 409)
  if (claim.status !== "pending" || !(Date.parse(claim.expiresAt) > Date.now())) {
    return c.json({ error: "This claim code expired after 24 hours." }, 410)
  }
  if (claim.coupon) return c.json({ error: "Verify this discount coupon in Billing / POS checkout." }, 409)
  const saved = await markOrdinaryClaimVerified(normalizedCode, claim, user.id)
  if (!saved) return c.json({ error: "This claim code has expired or already been used." }, 409)
  return c.json({ claim: saved })
})

async function markOrdinaryClaimVerified(code: string, claim: any, ownerId: string) {
  const { data: saved, error } = await adminClient().rpc("perklyn_verify_ordinary_claim", {
    p_code: code, p_business_id: Number(claim.businessId), p_owner_id: ownerId,
  })
  if (error) throw error
  if (saved) background(recordOrdinaryClaimVerification(saved, ownerId))
  return saved
}

async function recordOrdinaryClaimVerification(claim: any, ownerId: string) {
  const ownerState = (await kv.get(`state:${ownerId}`)) ?? {}
  ownerState.activities = [
    {
      id: Date.now(),
      businessId: claim.businessId,
      customerName: claim.customerName,
      phone: claim.phone,
      type: "claimed",
      points: claim.points,
      description: `Reward verified in store: ${claim.title}`,
      occurredAt: new Date().toISOString(),
    },
    ...(ownerState.activities ?? []),
  ]
  await kv.set(`state:${ownerId}`, ownerState)
  const business = await activeBusiness(Number(claim.businessId))
  const customerLogin = await resolveCustomerUser(claim.phone)
  if (customerLogin) {
    background(
      dispatchNotification(customerLogin.userId, "customer", {
        type: "reward_verified",
        category: "loyaltyActivity",
        title: "Reward verified",
        body: `${business?.name ?? "The business"} verified your ${claim.title}.`,
        businessId: Number(claim.businessId),
        businessName: business?.name,
        data: { rewardTitle: claim.title, status: "verified" },
      }),
    )
  }
}

Deno.serve(app.fetch)
