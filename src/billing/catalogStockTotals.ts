import type { CatalogItem } from "./types"

export function catalogStockTotal(items: readonly Pick<CatalogItem, "stockQuantity">[]) {
  // Sum in thousandths, matching the stored stock precision.
  const thousandths = items.reduce(
    (total, { stockQuantity }) => total + Math.round((stockQuantity ?? 0) * 1000),
    0,
  )
  return thousandths / 1000
}
