import { describe, expect, it } from "vitest"
import { catalogStockTotal } from "./catalogStockTotals"

describe("catalog stock total", () => {
  it("adds tracked balances and ignores untracked quantities", () => {
    expect(catalogStockTotal([
      { stockQuantity: 8.125 },
      { stockQuantity: -2.25 },
      { stockQuantity: 0 },
      { stockQuantity: null },
      {},
    ])).toBe(5.875)
  })

  it("preserves negative balances and sums decimal quantities precisely", () => {
    expect(catalogStockTotal([
      { stockQuantity: 0.1 },
      { stockQuantity: 0.2 },
      { stockQuantity: -0.3 },
    ])).toBe(0)
    expect(catalogStockTotal([{ stockQuantity: -0.005 }])).toBe(-0.005)
  })

  it("returns zero for empty or entirely untracked matches", () => {
    expect(catalogStockTotal([])).toBe(0)
    expect(catalogStockTotal([{ stockQuantity: null }, {}])).toBe(0)
  })

  it("includes all matches even when only the first 500 rows are displayed", () => {
    const matches = Array.from({ length: 501 }, () => ({ stockQuantity: 2 }))
    expect(catalogStockTotal(matches)).toBe(1002)
  })
})
