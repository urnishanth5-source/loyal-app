export const subscriptionCapabilities = [
  "loyalty",
  "billing",
  "accounts",
  "nfc",
  "rfid",
  "broadcast",
  "points",
  "rewards",
  "card",
  "connect",
  "website",
  "beacon",
  "custom",
] as const

export type SubscriptionCapability =
  (typeof subscriptionCapabilities)[number]

export const allSubscriptionCapabilities = [...subscriptionCapabilities]

export const safeEntitlements = (
  value: unknown,
): SubscriptionCapability[] =>
  Array.isArray(value)
    ? subscriptionCapabilities.filter((capability) =>
        value.includes(capability),
      )
    : []

type ManualBusinessSettings = {
  billingEnabled?: boolean
  accountsEnabled?: boolean
  featureEntitlements?: unknown
  monthlySupportLimit?: unknown
}
const supportLimit = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : 0

export const resolveSubscriptionAccess = (
  subscription: any,
  capability?: SubscriptionCapability,
  now = Date.now(),
  manual: ManualBusinessSettings = {},
) => {
  const exempt = !subscription?.payment_required
  const useManualSettings = exempt || (subscription?.signup_method === "admin_converted" && !subscription.tier_id)
  const manualFeatures = Array.isArray(manual.featureEntitlements)
    ? safeEntitlements(manual.featureEntitlements)
    : allSubscriptionCapabilities.filter((feature) => feature !== "custom")
  const entitlements = useManualSettings
    ? allSubscriptionCapabilities.filter((feature) => {
      if (feature === "loyalty") return true
      if (feature === "billing") return manual.billingEnabled !== false
      if (feature === "accounts") return manual.accountsEnabled !== false
      return manualFeatures.includes(feature)
    })
    : safeEntitlements(subscription.subscription_tiers?.entitlements)
  const monthlySupportLimit = supportLimit(useManualSettings
    ? manual.monthlySupportLimit : subscription.subscription_tiers?.monthly_support_limit)
  const override = String(subscription?.access_override ?? "none")
  const graceEnds = subscription?.grace_ends_at
    ? new Date(subscription.grace_ends_at).getTime()
    : 0
  const periodEnds = subscription?.current_period_end
    ? new Date(subscription.current_period_end).getTime()
    : 0
  const hasPaidPeriod = (!subscription?.dodo_subscription_id && !subscription?.cashfree_sandbox) || periodEnds > now
  let active =
    exempt ||
    subscription.status === "exempt" ||
    (["authenticated", "active"].includes(subscription.status) && hasPaidPeriod) ||
    (subscription.status === "past_due" && graceEnds > now) ||
    (subscription.status === "halted" && graceEnds > now) ||
    (subscription.status === "pending" && graceEnds > now) ||
    (subscription.status === "cancel_at_period_end" && periodEnds > now)
  if (subscription?.cashfree_billing) active = ["active", "cancel_at_period_end"].includes(subscription.status)
    && Date.parse(subscription.current_period_start ?? "") <= now && periodEnds > now
  if (override === "force_active") active = true
  if (override === "force_restricted") active = false
  if (active && capability && !entitlements.includes(capability))
    return {
      active: false,
      exempt,
      entitlements,
      monthlySupportLimit,
      reason: "This feature is not enabled for this business.",
      subscription,
    }
  return {
    active,
    exempt,
    entitlements,
    monthlySupportLimit,
    reason: active
      ? ""
      : "A business subscription payment is required to use this feature.",
    subscription,
  }
}
