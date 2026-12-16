export const subscriptionCapabilities = [
  "loyalty",
  "billing",
  "accounts",
  "nfc",
  "rfid",
  "broadcast",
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

export const resolveSubscriptionAccess = (
  subscription: any,
  capability?: SubscriptionCapability,
  now = Date.now(),
) => {
  if (!subscription)
    return {
      active: true,
      exempt: true,
      entitlements: allSubscriptionCapabilities,
      reason: "",
      subscription: null,
    }
  const entitlements =
    !subscription.payment_required ||
    (subscription.signup_method === "admin_converted" &&
      !subscription.tier_id)
      ? allSubscriptionCapabilities
      : safeEntitlements(subscription.subscription_tiers?.entitlements)
  const override = String(subscription.access_override ?? "none")
  const graceEnds = subscription.grace_ends_at
    ? new Date(subscription.grace_ends_at).getTime()
    : 0
  const periodEnds = subscription.current_period_end
    ? new Date(subscription.current_period_end).getTime()
    : 0
  const hasPaidPeriod = !subscription.dodo_subscription_id || periodEnds > now
  let active =
    !subscription.payment_required ||
    subscription.status === "exempt" ||
    (["authenticated", "active"].includes(subscription.status) && hasPaidPeriod) ||
    (subscription.status === "past_due" && graceEnds > now) ||
    (subscription.status === "halted" && graceEnds > now) ||
    (subscription.status === "pending" && graceEnds > now) ||
    (subscription.status === "cancel_at_period_end" && periodEnds > now)
  if (override === "force_active") active = true
  if (override === "force_restricted") active = false
  if (active && capability && !entitlements.includes(capability))
    return {
      active: false,
      exempt: false,
      entitlements,
      reason: "This feature is not included in the current subscription tier.",
      subscription,
    }
  return {
    active,
    exempt: !subscription.payment_required,
    entitlements,
    reason: active
      ? ""
      : "A business subscription payment is required to use this feature.",
    subscription,
  }
}
