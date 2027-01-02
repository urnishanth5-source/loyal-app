export const defaultStockMovementRules = {
  fastDays: 7,
  fastMinimumPercent: 60,
  slowDays: 30,
  slowMinimumPercent: 20,
  slowMaximumPercent: 40,
  deadDays: 60,
}

export type StockMovementRules = typeof defaultStockMovementRules
export type StockMovementBucket = "fast" | "slow" | "dead"

export const stockMovementRulesHelp =
  "Use whole days from 1 to 3650. Slow can be the same day as Fast or later; Dead must be later than Slow. Enter a Fast percentage above 0% and no more than 100%, and a Slow range from 0% to 100% with the minimum no greater than the maximum."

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
  const { fastDays, fastMinimumPercent, slowDays, slowMinimumPercent, slowMaximumPercent, deadDays } = value as StockMovementRules
  return [fastDays, slowDays, deadDays].every((day) => Number.isInteger(day) && day >= 1 && day <= 3650) &&
    fastDays <= slowDays && slowDays < deadDays &&
    [fastMinimumPercent, slowMinimumPercent, slowMaximumPercent].every((percent) =>
      Number.isFinite(percent) && percent >= 0 && percent <= 100 && Number(percent.toFixed(2)) === percent) &&
    fastMinimumPercent > 0 && slowMinimumPercent <= slowMaximumPercent
}

export function normalizeStockMovementRules(value: unknown): StockMovementRules {
  if (!value || typeof value !== "object") return { ...defaultStockMovementRules }
  const { fastDays, fastMinimumPercent, slowDays, slowMinimumPercent, slowMaximumPercent, deadDays } =
    value as Partial<StockMovementRules>
  const dayRules = {
    ...defaultStockMovementRules,
    fastDays: fastDays ?? defaultStockMovementRules.fastDays,
    slowDays: slowDays ?? defaultStockMovementRules.slowDays,
    deadDays: deadDays ?? defaultStockMovementRules.deadDays,
  }
  if (!validStockMovementRules(dayRules)) return { ...defaultStockMovementRules }
  const rules = {
    ...dayRules,
    fastMinimumPercent: fastMinimumPercent ?? dayRules.fastMinimumPercent,
    slowMinimumPercent: slowMinimumPercent ?? dayRules.slowMinimumPercent,
    slowMaximumPercent: slowMaximumPercent ?? dayRules.slowMaximumPercent,
  }
  // Legacy settings retain their dates; a fixed number of units cannot become a percentage.
  return validStockMovementRules(rules) ? rules : dayRules
}
