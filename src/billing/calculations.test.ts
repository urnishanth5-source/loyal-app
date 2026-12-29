import { describe, expect, it } from "vitest"
import { billingPercentageDiscountPaise, calculateBillingTotals } from "./calculations"
import type { CartLine } from "./types"
import { readRewardCoupon, rewardCouponAmount } from "../../supabase/functions/server/reward_coupon"

const line = (patch: Partial<CartLine> = {}): CartLine => ({
  id: "line-1",
  itemType: "product",
  name: "Test item",
  hsnSac: "1234",
  unit: "unit",
  quantity: 1,
  unitPricePaise: 11800,
  gstRateBps: 1800,
  priceIncludesTax: true,
  lineDiscountPaise: 0,
  ...patch,
})

describe("billing calculations", () => {
  it("stacks a percent coupon after item and bill discounts before GST", () => {
    const lines = [line({ unitPricePaise: 12000, priceIncludesTax: false, lineDiscountPaise: 1000 })]
    const manual = calculateBillingTotals(lines, 1000, "33", "29")
    const coupon = rewardCouponAmount({ type: "percent", value: 2500 },
      manual.purchaseSubtotalPaise - manual.lineDiscountPaise, manual.cartDiscountPaise)
    expect(coupon).toBe(2500)
    expect(calculateBillingTotals(lines, manual.cartDiscountPaise + coupon, "33", "29"))
      .toMatchObject({ taxablePaise: 7500, igstPaise: 1350, totalPaise: 8850 })
  })

  it("caps a fixed coupon at the remaining bill and rejects invalid reward configurations", () => {
    const coupon = readRewardCoupon({ type: "fixed", value: 10000 })!
    expect(rewardCouponAmount(coupon, 5000, 3000)).toBe(2000)
    expect(rewardCouponAmount(coupon, 5000, 6000)).toBe(0)
    expect(readRewardCoupon(undefined)).toBeNull()
    expect(() => readRewardCoupon({ type: "percent", value: 10001 })).toThrow()
    expect(() => readRewardCoupon({ type: "fixed", value: 0.5 })).toThrow()
  })
  it("recalculates the bill discount after an added item and item-level discounts", () => {
    const lines = [line({ unitPricePaise: 10000, gstRateBps: 0, lineDiscountPaise: 1000 }),
      line({ id: "added-item", unitPricePaise: 5000, gstRateBps: 0 })]
    const discount = billingPercentageDiscountPaise(lines, 10)
    expect(discount).toBe(1400)
    expect(calculateBillingTotals(lines, discount, "33", "33").totalPaise).toBe(12600)
  })

  it("extracts inclusive GST and splits intrastate tax", () => {
    const totals = calculateBillingTotals([line()], 0, "33", "33")
    expect(totals.taxablePaise).toBe(10000)
    expect(totals.cgstPaise).toBe(900)
    expect(totals.sgstPaise).toBe(900)
    expect(totals.igstPaise).toBe(0)
    expect(totals.totalPaise).toBe(11800)
  })

  it("adds exclusive GST and uses IGST for interstate sales", () => {
    const totals = calculateBillingTotals(
      [line({ unitPricePaise: 10000, priceIncludesTax: false })],
      0,
      "33",
      "29",
    )
    expect(totals.taxablePaise).toBe(10000)
    expect(totals.igstPaise).toBe(1800)
    expect(totals.totalPaise).toBe(11800)
  })

  it("allocates a cart discount exactly across multiple lines", () => {
    const totals = calculateBillingTotals(
      [
        line({ id: "a", unitPricePaise: 10000, gstRateBps: 0 }),
        line({ id: "b", unitPricePaise: 20000, gstRateBps: 0 }),
      ],
      1001,
      "33",
      "33",
    )
    expect(
      totals.lines.reduce(
        (sum, item) => sum + item.allocatedCartDiscountPaise,
        0,
      ),
    ).toBe(1001)
    expect(totals.totalPaise).toBe(28999)
  })

  it("supports three-decimal quantities and clamps excessive discounts", () => {
    const totals = calculateBillingTotals(
      [
        line({
          quantity: 1.25,
          unitPricePaise: 8000,
          gstRateBps: 0,
          lineDiscountPaise: 20000,
        }),
      ],
      5000,
      "33",
      "33",
    )
    expect(totals.subtotalPaise).toBe(10000)
    expect(totals.lineDiscountPaise).toBe(10000)
    expect(totals.totalPaise).toBe(0)
  })

  it("records a return at its normal price with a negative total", () => {
    const totals = calculateBillingTotals(
      [line({ lineType: "return", lineDiscountPaise: 500 })],
      0,
      "33",
      "33",
    )
    expect(totals.purchaseSubtotalPaise).toBe(0)
    expect(totals.returnSubtotalPaise).toBe(11800)
    expect(totals.lineDiscountPaise).toBe(0)
    expect(totals.totalPaise).toBe(-11800)
  })

  it("supports a mixed bill with a positive net total", () => {
    const totals = calculateBillingTotals(
      [
        line({ id: "purchase", unitPricePaise: 20000, gstRateBps: 0 }),
        line({
          id: "return",
          lineType: "return",
          unitPricePaise: 5000,
          gstRateBps: 0,
        }),
      ],
      1000,
      "33",
      "33",
    )
    expect(totals.purchaseSubtotalPaise).toBe(20000)
    expect(totals.returnSubtotalPaise).toBe(5000)
    expect(totals.cartDiscountPaise).toBe(1000)
    expect(totals.totalPaise).toBe(14000)
  })

  it("supports a mixed bill with a zero net total", () => {
    const totals = calculateBillingTotals(
      [
        line({ id: "purchase", gstRateBps: 0 }),
        line({ id: "return", lineType: "return", gstRateBps: 0 }),
      ],
      0,
      "33",
      "33",
    )
    expect(totals.totalPaise).toBe(0)
  })

  it("supports a mixed bill with a negative net total", () => {
    const totals = calculateBillingTotals(
      [
        line({ id: "purchase", unitPricePaise: 5000, gstRateBps: 0 }),
        line({
          id: "return",
          lineType: "return",
          unitPricePaise: 8000,
          gstRateBps: 0,
        }),
      ],
      0,
      "33",
      "33",
    )
    expect(totals.totalPaise).toBe(-3000)
  })
})
