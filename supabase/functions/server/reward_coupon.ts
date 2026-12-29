export type RewardCoupon = { type: "percent" | "fixed"; value: number }

export function readRewardCoupon(input: unknown): RewardCoupon | null {
  if (input == null) return null
  const { type, value } = input as Partial<RewardCoupon>
  if ((type !== "percent" && type !== "fixed") || typeof value !== "number" ||
    !Number.isSafeInteger(value) || value < 1 || value > (type === "percent" ? 10_000 : 100_000_000))
    throw new Error("Enter a valid coupon discount.")
  return { type, value }
}

export function rewardCouponAmount(coupon: RewardCoupon, subtotal: number, manualDiscount: number) {
  const remaining = Math.max(0, subtotal - manualDiscount)
  return Math.min(remaining, coupon.type === "fixed" ? coupon.value : Math.round(remaining * coupon.value / 10_000))
}
