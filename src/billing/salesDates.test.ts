import { describe, expect, it } from "vitest"
import { createCustomSalesBuckets, salesDateWindow } from "./salesDates"

describe("custom sales dates", () => {
  it("includes the whole final day without including the next midnight", () => {
    const { start, end } = salesDateWindow("2026-03-06", "2026-03-08")!
    expect(start).toEqual(new Date(2026, 2, 6))
    expect(new Date(end.getTime() - 1)).toEqual(new Date(2026, 2, 8, 23, 59, 59, 999))
    expect(end).toEqual(new Date(2026, 2, 9))
  })

  it("keeps a single day valid and groups long ranges without gaps", () => {
    expect(createCustomSalesBuckets(salesDateWindow("2026-01-12", "2026-01-12")!)).toHaveLength(1)
    const window = salesDateWindow("2025-12-25", "2026-03-10")!
    const buckets = createCustomSalesBuckets(window)
    expect(buckets.length).toBeLessThanOrEqual(8)
    for (const day = new Date(window.start); day < window.end; day.setDate(day.getDate() + 1))
      expect(buckets.filter((bucket) => bucket.matches(day))).toHaveLength(1)
    expect(buckets.some((bucket) => bucket.matches(window.end))).toBe(false)
  })

  it("rejects missing, invalid and reversed dates", () => {
    expect(salesDateWindow("", "2026-03-08")).toBeNull()
    expect(salesDateWindow("2026-02-30", "2026-03-08")).toBeNull()
    expect(salesDateWindow("2026-03-09", "2026-03-08")).toBeNull()
  })
})
