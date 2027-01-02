import type { BillingSettings, CatalogItem } from "./types"

const optionGroups = {
  brand: "brands",
  design: "designs",
  size: "sizes",
  category: "categories",
} as const
const optionFields = Object.keys(optionGroups) as (keyof typeof optionGroups)[]

export function createCatalogRepeatTemplate(
  item: Omit<CatalogItem, "id" | "businessId" | "barcode" | "sku" | "stockQuantity">,
) {
  return {
    name: item.name,
    itemType: item.itemType,
    brand: item.brand ?? "",
    design: item.design ?? "",
    size: item.size ?? "",
    category: item.category ?? "",
    customValues: { ...item.customValues },
    hsnSac: item.hsnSac,
    unit: item.unit,
    pricePaise: item.pricePaise,
    costPricePaise: item.costPricePaise ?? null,
    gstRateBps: item.gstRateBps,
    priceIncludesTax: item.priceIncludesTax,
    discountType: item.discountType,
    discountValue: item.discountValue,
    active: item.active,
  }
}

export type CatalogRepeatTemplate = ReturnType<typeof createCatalogRepeatTemplate>
type CatalogRepeatOptions = Pick<BillingSettings, "catalogOptions" | "catalogCustomFields" | "catalogCustomOptions">

export function buildCatalogRepeatDraft(
  defaults: CatalogItem,
  template: CatalogRepeatTemplate,
  settings: CatalogRepeatOptions,
) {
  const draft = { ...defaults, ...template }
  let clearedOptions = false
  for (const field of optionFields) {
    if (draft[field] && !settings.catalogOptions[optionGroups[field]].includes(draft[field])) {
      draft[field] = ""
      clearedOptions = true
    }
  }
  draft.customValues = Object.fromEntries(
    Object.entries(template.customValues).filter(([field, value]) => {
      if (!value) return false
      const available = settings.catalogCustomFields.includes(field) &&
        settings.catalogCustomOptions[field]?.includes(value)
      if (!available) clearedOptions = true
      return available
    }),
  )
  return { draft, clearedOptions }
}

type TemplateStorage = Pick<Storage, "getItem" | "setItem">
const storageKey = (businessId: number) => `perklyn:catalog-repeat:v1:${businessId}`
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

export function readCatalogRepeatTemplate(businessId: number, storage?: TemplateStorage): CatalogRepeatTemplate | null {
  try {
    const raw = (storage ?? window.localStorage).getItem(storageKey(businessId))
    if (!raw) return null
    const record: unknown = JSON.parse(raw)
    if (!isRecord(record) || record.version !== 1 || record.businessId !== businessId) return null
    const item = record.template
    if (!isRecord(item) ||
      !["name", "hsnSac", "unit", ...optionFields].every((field) => typeof item[field] === "string") ||
      (item.itemType !== "product" && item.itemType !== "service") ||
      !isFiniteNumber(item.pricePaise) ||
      (item.costPricePaise !== null && !isFiniteNumber(item.costPricePaise)) ||
      !isFiniteNumber(item.gstRateBps) || ![0, 500, 1200, 1800, 2800].includes(item.gstRateBps) ||
      typeof item.priceIncludesTax !== "boolean" ||
      (item.discountType !== "none" && item.discountType !== "percent" && item.discountType !== "fixed") ||
      !isFiniteNumber(item.discountValue) || typeof item.active !== "boolean" ||
      !isRecord(item.customValues) || !Object.values(item.customValues).every((value) => typeof value === "string")
    ) return null
    // Project the saved data through the same allowlist as a server response.
    return createCatalogRepeatTemplate(item as CatalogRepeatTemplate)
  } catch {
    return null
  }
}

export function writeCatalogRepeatTemplate(businessId: number, template: CatalogRepeatTemplate, storage?: TemplateStorage) {
  try {
    (storage ?? window.localStorage).setItem(storageKey(businessId), JSON.stringify({ version: 1, businessId, template }))
  } catch {
    // The current workspace still has its in-memory template.
  }
}
