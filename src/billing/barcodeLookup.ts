export function findActiveBarcodeItem<T extends { active: boolean; barcode?: string }>(items: T[], value: string): T | undefined {
  const barcode = value.trim()
  if (!barcode) return undefined
  return items.find((item) => item.active && item.barcode === barcode)
}
