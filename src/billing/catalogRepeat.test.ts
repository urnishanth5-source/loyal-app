import { describe, expect, it } from "vitest"
import {
  buildCatalogRepeatDraft,
  createCatalogRepeatTemplate,
  readCatalogRepeatTemplate,
  writeCatalogRepeatTemplate,
} from "./catalogRepeat"
import type { CatalogItem } from "./types"

const lastSaved: CatalogItem = {
  id: "item-1",
  businessId: 1,
  itemType: "product",
  name: "Cotton shirt",
  brand: "Perklyn",
  design: "Checked",
  size: "M",
  category: "Clothing",
  barcode: "8901234567890",
  sku: "SHIRT-M",
  stockQuantity: 12,
  customValues: { Color: "Blue", Material: "Cotton" },
  hsnSac: "6109",
  unit: "pcs",
  pricePaise: 49900,
  costPricePaise: 25000,
  gstRateBps: 500,
  priceIncludesTax: true,
  discountType: "percent",
  discountValue: 10,
  active: true,
}
const defaults: CatalogItem = { ...lastSaved, id: "", businessId: 2, barcode: "", sku: "", stockQuantity: 0 }
const settings = {
  catalogOptions: { brands: ["Perklyn"], designs: ["Checked"], sizes: ["M"], categories: ["Clothing"] },
  catalogCustomFields: ["Color", "Material"],
  catalogCustomOptions: { Color: ["Blue"], Material: ["Cotton"] },
}
const createStorage = () => {
  const entries = new Map<string, string>()
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
  }
}

describe("repeat last catalog item", () => {
  it("copies editable details without exposing the original identifiers or stock", () => {
    const template = createCatalogRepeatTemplate(lastSaved)
    for (const field of ["id", "businessId", "barcode", "sku", "stockQuantity"]) {
      expect(template).not.toHaveProperty(field)
    }
    const { draft, clearedOptions } = buildCatalogRepeatDraft(defaults, template, settings)
    expect(draft).toEqual({ ...lastSaved, id: "", businessId: 2, barcode: "", sku: "", stockQuantity: 0 })
    expect(clearedOptions).toBe(false)
    expect(draft.customValues).not.toBe(template.customValues)
    expect(template.customValues).not.toBe(lastSaved.customValues)
  })

  it("clears removed standard and custom options while preserving valid options", () => {
    const { draft, clearedOptions } = buildCatalogRepeatDraft(defaults, createCatalogRepeatTemplate(lastSaved), {
      ...settings,
      catalogOptions: { ...settings.catalogOptions, designs: [] },
      catalogCustomFields: ["Color"],
      catalogCustomOptions: { Color: ["Red"], Material: ["Cotton"] },
    })
    expect(draft).toMatchObject({ brand: "Perklyn", design: "", size: "M", category: "Clothing", customValues: {} })
    expect(Object.keys(draft.customValues)).toHaveLength(0)
    expect(clearedOptions).toBe(true)
  })

  it("reloads the remembered item only for the matching business", () => {
    const storage = createStorage()
    const template = createCatalogRepeatTemplate(lastSaved)
    writeCatalogRepeatTemplate(1, template, storage)
    expect(readCatalogRepeatTemplate(1, storage)).toEqual(template)
    expect(readCatalogRepeatTemplate(2, storage)).toBeNull()
    const stored = [...storage.entries.values()][0]
    storage.setItem("perklyn:catalog-repeat:v1:2", stored)
    expect(readCatalogRepeatTemplate(2, storage)).toBeNull()
  })

  it("ignores malformed JSON, incompatible versions, and invalid field values", () => {
    const storage = createStorage()
    const key = "perklyn:catalog-repeat:v1:1"
    storage.setItem(key, "{")
    expect(readCatalogRepeatTemplate(1, storage)).toBeNull()
    const template = createCatalogRepeatTemplate(lastSaved)
    storage.setItem(key, JSON.stringify({ version: 2, businessId: 1, template }))
    expect(readCatalogRepeatTemplate(1, storage)).toBeNull()
    storage.setItem(key, JSON.stringify({ version: 1, businessId: 1, template: { ...template, pricePaise: "49900" } }))
    expect(readCatalogRepeatTemplate(1, storage)).toBeNull()
  })

  it("does not throw when browser storage is unavailable", () => {
    const blocked = () => { throw new Error("Storage is blocked") }
    const storage = { getItem: blocked, setItem: blocked }
    expect(readCatalogRepeatTemplate(1, storage)).toBeNull()
    expect(() => writeCatalogRepeatTemplate(1, createCatalogRepeatTemplate(lastSaved), storage)).not.toThrow()
  })
})
