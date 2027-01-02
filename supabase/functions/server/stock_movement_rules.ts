export const defaultStockMovementRules = {
  fastDays: 7,
  fastMinimum: 5,
  slowDays: 30,
  deadDays: 60,
}

export type StockMovementRules = typeof defaultStockMovementRules
export type StockMovementBucket = "fast" | "slow" | "dead"

const indiaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
})

export function stockBusinessDate(now = new Date()) {
  const parts = Object.fromEntries(indiaDate.formatToParts(now).map(({ type, value }) => [type, value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function parseStockAddedDate(value: unknown, today = stockBusinessDate()): string | null {
  if (value == null || value === "") return null
  if (typeof value !== "string") throw new Error("Stock Added Date must use YYYY-MM-DD.")
  const day = value.trim()
  if (!day) return null
  const date = new Date(`${day}T00:00:00Z`)
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error("Stock Added Date must be a valid YYYY-MM-DD date.")
  }
  if (day > today) throw new Error("Stock Added Date cannot be in the future.")
  return day
}

export function validStockMovementRules(value: unknown): value is StockMovementRules {
  if (!value || typeof value !== "object") return false
  const { fastDays, fastMinimum, slowDays, deadDays } = value as StockMovementRules
  return [fastDays, slowDays, deadDays].every((day) => Number.isInteger(day) && day >= 1 && day <= 3650) &&
    fastDays < slowDays && slowDays < deadDays &&
    Number.isFinite(fastMinimum) && fastMinimum > 0 && fastMinimum <= 99999999999.999 &&
    Number(fastMinimum.toFixed(3)) === fastMinimum
}
