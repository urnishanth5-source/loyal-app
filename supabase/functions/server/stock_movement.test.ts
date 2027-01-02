import { describe, expect, it } from "vitest"
import { replayStockMovement, type StockMovementEvent } from "./stock_movement"
import {
  defaultStockMovementRules as rules,
  normalizeStockMovementRules,
  parseStockAddedDate,
  stockBusinessDate,
  validStockMovementRules,
} from "./stock_movement_rules"

const event = (tx: number, time: string, kind: StockMovementEvent["kind"], quantity: number, overrides: Partial<StockMovementEvent> = {}): StockMovementEvent => ({
  id: tx, transaction_id: String(tx), occurred_at: time, kind, quantity,
  receipt_date: null, source: null, invoice_id: null, line_id: null, ...overrides,
})
const time = (day: number) => `2026-01-${String(day).padStart(2, "0")}T09:00:00Z`
const receipt = (tx: number, day: number, units: number, source: "manual" | "excel" = "manual") =>
  event(tx, time(day), "balance", units, { receipt_date: time(day).slice(0, 10), source })
const sale = (tx: number, day: number, units: number, invoice = "invoice", line = "line") => [
  event(tx, time(day), "balance", -units),
  event(tx, time(day), "purchase", units, { invoice_id: invoice, line_id: line }),
]
const report = (events: StockMovementEvent[], today = "2026-04-01") =>
  replayStockMovement(events, { ...rules, slowMinimumPercent: 0, slowMaximumPercent: 100 }, today)

describe("stock movement rules and replay", () => {
  it("uses India calendar dates and validates independent thresholds", () => {
    expect(stockBusinessDate(new Date("2026-01-01T18:30:00Z"))).toBe("2026-01-02")
    expect(validStockMovementRules(rules)).toBe(true)
    expect(validStockMovementRules({ ...rules, fastMinimumPercent: 1.25 })).toBe(true)
    expect(validStockMovementRules({ ...rules, fastDays: rules.slowDays + 1 })).toBe(false)
    expect(validStockMovementRules({ ...rules, deadDays: rules.slowDays })).toBe(false)
    expect(validStockMovementRules({ ...rules, fastMinimumPercent: 0.001 })).toBe(false)
    expect(validStockMovementRules({ ...rules, fastMinimumPercent: 0 })).toBe(false)
    expect(validStockMovementRules({ ...rules, slowMinimumPercent: 80, slowMaximumPercent: 20 })).toBe(false)
    expect(validStockMovementRules({ ...rules, slowMinimumPercent: 0, slowMaximumPercent: 100 })).toBe(true)
    expect(parseStockAddedDate(" ", "2026-01-01")).toBeNull()
    expect(() => parseStockAddedDate("2026-02-30", "2026-03-01")).toThrow("valid")
    expect(() => parseStockAddedDate("2026-01-02", "2026-01-01")).toThrow("future")
  })

  it("accepts and preserves a shared Fast and Slow day with separate percentages", () => {
    const configured = {
      fastDays: 30, slowDays: 30, deadDays: 75,
      fastMinimumPercent: 65, slowMinimumPercent: 30, slowMaximumPercent: 60,
    }
    expect(validStockMovementRules(configured)).toBe(true)
    expect(normalizeStockMovementRules(configured)).toEqual(configured)
    const classify = (sold: number) => replayStockMovement(
      [receipt(1, 1, 20), ...sale(2, 31, sold)],
      configured,
      "2026-01-31",
    ).batches[0]?.bucket
    expect(classify(13)).toBe("fast")
    expect(classify(12)).toBe("slow")
  })

  it("includes the last fast day, equality at minimum, and sold-out fast stock", () => {
    const history = [receipt(1, 1, 5), ...sale(2, 8, 5)]
    expect(report(history).batches).toEqual([expect.objectContaining({ bucket: "fast", sold: 5, remaining: 0, fastSold: 5 })])
    expect(report([receipt(1, 1, 6), ...sale(2, 9, 5)]).batches[0]).toMatchObject({ bucket: "slow", fastSold: 0 })
    expect(report([receipt(1, 1, 25), ...sale(2, 8, 15)]).batches[0]).toMatchObject({ bucket: "fast", fastSold: 15 })
    expect(report([receipt(1, 1, 25), ...sale(2, 8, 14.999)]).batches[0]).toMatchObject({ bucket: "slow" })
    expect(report([receipt(1, 1, 25), ...sale(2, 9, 15)]).batches[0]).toMatchObject({ bucket: "slow", fastSold: 0 })
  })

  it("includes both slow range endpoints and excludes batches outside the range", () => {
    const results = (sold: number, today = "2026-01-31") =>
      replayStockMovement([receipt(1, 1, 25), ...sale(2, 10, sold)], rules, today).batches
    for (const sold of [5, 7.5, 10]) expect(results(sold)[0]).toMatchObject({ bucket: "slow", sold })
    expect(results(4.999)).toEqual([])
    expect(results(10.001)).toEqual([])
    expect(results(7.5, "2026-01-30")).toEqual([])
  })

  it("keeps Fast and Dead ahead of an overlapping Slow range", () => {
    const overlapping = { ...rules, slowMinimumPercent: 0, slowMaximumPercent: 100 }
    expect(replayStockMovement([receipt(1, 1, 25), ...sale(2, 8, 15)], overlapping, "2026-04-01").batches[0].bucket).toBe("fast")
    expect(replayStockMovement([receipt(1, 1, 25)], overlapping, "2026-04-01").batches[0].bucket).toBe("dead")
  })

  it("keeps existing day limits without treating legacy fixed units as a percentage", () => {
    expect(normalizeStockMovementRules({ fastDays: 10, fastMinimum: 5, slowDays: 21, deadDays: 90 }))
      .toEqual({ ...rules, fastDays: 10, slowDays: 21, deadDays: 90 })
    const configured = { ...rules, fastMinimumPercent: 75, slowMinimumPercent: 0, slowMaximumPercent: 10 }
    expect(normalizeStockMovementRules(configured)).toEqual(configured)
  })

  it("keeps pending, slow, and dead mutually exclusive and supports fractional stock", () => {
    const history = [receipt(1, 1, 8.125)]
    expect(report(history, "2026-01-30").batches).toEqual([])
    expect(report(history, "2026-01-31").batches[0]).toMatchObject({ bucket: "slow", remaining: 8.125 })
    expect(report(history, "2026-03-02").batches[0]).toMatchObject({ bucket: "dead", remaining: 8.125, sold: 0 })
  })

  it("uses undated inventory first and does not attribute prior sales to backdated imports", () => {
    const legacy = event(1, time(1), "balance", 8)
    const dated = { ...receipt(3, 5, 10, "excel"), receipt_date: "2026-01-01" }
    const result = report([legacy, ...sale(2, 3, 5, "old"), dated, ...sale(4, 6, 6, "new")])
    expect(result.balance).toBe(7)
    expect(result.batches[0]).toMatchObject({ bucket: "slow", sold: 3, fastSold: 3, remaining: 7, source: "excel" })
    expect(report([legacy, ...sale(2, 3, 5)]).batches).toEqual([])
  })

  it("absorbs negative stock and does not award sales for manual decreases", () => {
    const result = report([
      event(1, time(1), "balance", -4),
      receipt(2, 2, 10),
      event(3, time(3), "balance", -1),
    ])
    expect(result.balance).toBe(5)
    expect(result.batches[0]).toMatchObject({ bucket: "dead", starting: 10, sold: 0, remaining: 5 })
  })

  it("reverses linked refunds against the original qualifying window", () => {
    const result = report([
      receipt(1, 1, 10), ...sale(2, 2, 5),
      event(3, time(20), "balance", 2),
      event(3, time(20), "credit", 2, { invoice_id: "invoice", line_id: "line" }),
    ])
    expect(result.balance).toBe(7)
    expect(result.batches[0]).toMatchObject({ bucket: "slow", fastSold: 3, sold: 3, remaining: 7 })
  })

  it("retains dates on unchanged invoice units, dates edit increases, and reverses deleted sales", () => {
    const initial = [receipt(1, 1, 12), ...sale(2, 3, 4)]
    const edited = [
      ...initial,
      event(3, time(20), "balance", 4),
      event(3, time(20), "purchase", -4, { invoice_id: "invoice", line_id: "line" }),
      ...sale(3, 20, 7, "invoice", "edited"),
    ]
    expect(report(edited).batches[0]).toMatchObject({ bucket: "slow", sold: 7, fastSold: 4, remaining: 5 })
    expect(report([
      ...edited,
      event(4, time(21), "balance", 7),
      event(4, time(21), "purchase", -7, { invoice_id: "invoice", line_id: "edited" }),
    ]).batches[0]).toMatchObject({ bucket: "dead", sold: 0, remaining: 12 })
  })

  it("returns stock to the latest purchase and undoes a deleted standalone return", () => {
    const history = [
      receipt(1, 1, 5), ...sale(2, 2, 5, "first", "first"),
      receipt(3, 3, 7), ...sale(4, 4, 5, "second", "second"),
      event(5, time(20), "balance", 2),
      event(5, time(20), "return", 2, { invoice_id: "return", line_id: "return" }),
    ]
    expect(report(history).batches).toEqual([
      expect.objectContaining({ bucket: "fast", sold: 5, remaining: 0 }),
      expect.objectContaining({ bucket: "slow", sold: 3, remaining: 4 }),
    ])
    const deleted = report([
      ...history,
      event(6, time(21), "balance", -2),
      event(6, time(21), "return", -2, { invoice_id: "return", line_id: "return" }),
    ])
    expect(deleted.balance).toBe(2)
    expect(deleted.batches[1]).toMatchObject({ bucket: "fast", sold: 5, remaining: 2 })
  })

  it("closes prior batches when stock tracking is turned off", () => {
    const result = report([
      receipt(1, 1, 6),
      event(2, time(2), "close", -6),
      receipt(3, 3, 3),
    ])
    expect(result.balance).toBe(3)
    expect(result.batches).toEqual([expect.objectContaining({ starting: 3, remaining: 3 })])
  })
})
