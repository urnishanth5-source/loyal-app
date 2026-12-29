import { describe, expect, it } from "vitest"
import { resolveSubscriptionAccess } from "./subscription_access"

const now = Date.parse("2026-04-01T00:00:00.000Z")
const paid = (patch: Record<string, unknown> = {}) => ({
  payment_required: true,
  status: "active",
  access_override: "none",
  subscription_tiers: { entitlements: ["loyalty", "billing"] },
  ...patch,
})

describe("subscription access", () => {
  it("limits Cashfree Sandbox access to a verified paid period without changing legacy access", () => {
    expect(resolveSubscriptionAccess(paid({ cashfree_sandbox: true }), "billing", now).active).toBe(false)
    expect(resolveSubscriptionAccess(paid({ cashfree_sandbox: true, current_period_end: "2026-04-02Z" }), "billing", now).active).toBe(true)
    expect(resolveSubscriptionAccess(paid({ cashfree_sandbox: true, current_period_end: "2026-03-31Z" }), "billing", now).active).toBe(false)
    expect(resolveSubscriptionAccess(paid(), "billing", now).active).toBe(true)
  })
  it("grandfathers businesses without subscription state", () => {
    expect(resolveSubscriptionAccess(null, "accounts", now).active).toBe(true)
  })

  it("keeps code-created businesses exempt", () => {
    const result = resolveSubscriptionAccess(
      paid({ payment_required: false, status: "exempt" }),
      "accounts",
      now,
    )
    expect(result.active).toBe(true)
    expect(result.exempt).toBe(true)
  })

  it("enforces tier entitlements", () => {
    expect(resolveSubscriptionAccess(paid(), "billing", now).active).toBe(true)
    expect(resolveSubscriptionAccess(paid(), "accounts", now).active).toBe(
      false,
    )
  })

  it("applies saved Yes/No settings to one payment-exempt business", () => {
    const status = {
      featureEntitlements: ["rfid", "points", "custom"],
      billingEnabled: false, accountsEnabled: true, monthlySupportLimit: 4,
    }
    const custom = resolveSubscriptionAccess(null, "custom", now, status)
    expect(custom).toMatchObject({ active: true, exempt: true, monthlySupportLimit: 4 })
    expect(custom.entitlements).toEqual(["loyalty", "accounts", "rfid", "points", "custom"])
    expect(resolveSubscriptionAccess(null, "billing", now, status).active).toBe(false)
    expect(resolveSubscriptionAccess(null, "nfc", now, status).active).toBe(false)
    expect(resolveSubscriptionAccess(null, "nfc", now).active).toBe(true)
  })

  it("switches from per-business settings to the confirmed Dodo tier", () => {
    const status = { featureEntitlements: ["website", "custom"], billingEnabled: false, monthlySupportLimit: 9 }
    const waiting = paid({ signup_method: "admin_converted", tier_id: null, subscription_tiers: null,
      status: "pending", grace_ends_at: "2026-04-04T00:00:00Z" })
    expect(resolveSubscriptionAccess(waiting, "website", now, status)).toMatchObject({ active: true, monthlySupportLimit: 9 })
    const confirmed = { ...waiting, tier_id: "base", status: "active", dodo_subscription_id: "sub_confirmed",
      current_period_end: "2026-05-01T00:00:00Z", subscription_tiers: { entitlements: ["loyalty", "rfid"], monthly_support_limit: 2 } }
    expect(resolveSubscriptionAccess(confirmed, "website", now, status).active).toBe(false)
    expect(resolveSubscriptionAccess(confirmed, "rfid", now, status)).toMatchObject({ active: true, monthlySupportLimit: 2 })
  })

  it("allows a pending conversion during grace", () => {
    const result = resolveSubscriptionAccess(
      paid({
        signup_method: "admin_converted",
        tier_id: null,
        subscription_tiers: null,
        status: "pending",
        grace_ends_at: "2026-04-04T00:00:00.000Z",
      }),
      "accounts",
      now,
    )
    expect(result.active).toBe(true)
    expect(result.entitlements).toContain("accounts")
  })

  it("restricts after grace expires", () => {
    expect(
      resolveSubscriptionAccess(
        paid({
          status: "past_due",
          grace_ends_at: "2026-03-31T23:59:59.000Z",
        }),
        undefined,
        now,
      ).active,
    ).toBe(false)
  })

  it("allows a halted renewal during its recovery grace", () => {
    expect(
      resolveSubscriptionAccess(
        paid({
          status: "halted",
          grace_ends_at: "2026-04-03T00:00:00.000Z",
        }),
        undefined,
        now,
      ).active,
    ).toBe(true)
  })

  it("keeps cancelled-at-period-end access until the paid boundary", () => {
    expect(
      resolveSubscriptionAccess(
        paid({
          status: "cancel_at_period_end",
          current_period_end: "2026-04-10T00:00:00.000Z",
        }),
        undefined,
        now,
      ).active,
    ).toBe(true)
  })

  it("applies force overrides", () => {
    expect(
      resolveSubscriptionAccess(
        paid({ status: "halted", access_override: "force_active" }),
        undefined,
        now,
      ).active,
    ).toBe(true)
    expect(
      resolveSubscriptionAccess(
        paid({ access_override: "force_restricted" }),
        undefined,
        now,
      ).active,
    ).toBe(false)
  })

  it("requires a verified paid-through date for active Dodo access", () => {
    const dodo = { dodo_subscription_id: "sub_test" }
    expect(resolveSubscriptionAccess(paid(dodo), "billing", now).active).toBe(false)
    expect(resolveSubscriptionAccess(
      paid({ ...dodo, current_period_end: "2026-04-01T00:00:00Z" }), "billing", now,
    ).active).toBe(false)
    expect(resolveSubscriptionAccess(
      paid({ ...dodo, current_period_end: "2026-04-02T00:00:00Z" }), "billing", now,
    ).active).toBe(true)
  })
})
