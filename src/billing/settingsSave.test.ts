import { describe, expect, it } from "vitest"
import { billingSettingsWereSaved } from "./settingsSave"

const submitted = {
  receiptFooter: " Thank you! ",
  barcodeLabel: {
    sheetWidthMm: 100,
    sheetHeightMm: 25,
    stickersPerSheet: 2,
    paddingMm: 0,
    barcodeHeightMm: 15,
    barcodeModuleWidth: 1.4,
    textSizePt: 8,
    mrpSizePt: 18.5,
    showBusinessName: true,
    businessName: "",
    showBarcodeValue: true,
    showName: true,
    showPrice: false,
    showSku: false,
    showHsn: false,
    showBrand: false,
    showSize: false,
    customText: "",
  },
  catalogCustomFields: ["Material", "Color", "Collection"],
  catalogCustomOptions: { Material: ["Cotton"], Color: ["Blue"] },
  catalogOptions: { brands: ["Perklyn"], designs: [], sizes: [], categories: [] },
}

const saved = { ...submitted, receiptFooter: "Thank you!" }

describe("billing settings save confirmation", () => {
  it("accepts reordered JSON keys and empty options for a new custom field", () => {
    const { paddingMm, ...rest } = saved.barcodeLabel
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      barcodeLabel: { paddingMm, ...rest },
      catalogCustomOptions: { Color: ["Blue"], Collection: [], Material: ["Cotton"] },
    })).toBe(true)
  })

  it("rejects a response that resets valid barcode values", () => {
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      barcodeLabel: { ...saved.barcodeLabel, paddingMm: 1.5 },
    })).toBe(false)
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      barcodeLabel: { ...saved.barcodeLabel, businessName: "Perklyn" },
    })).toBe(false)
  })

  it("rejects a response that resets the independently selected MRP size", () => {
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      barcodeLabel: { ...saved.barcodeLabel, mrpSizePt: 13 },
    })).toBe(false)
  })

  it("rejects missing fields and dropped option values", () => {
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      catalogCustomFields: ["Material", "Color"],
    })).toBe(false)
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      catalogCustomOptions: { Material: ["Cotton"], Color: [] },
    })).toBe(false)
    expect(billingSettingsWereSaved(submitted, {
      ...saved,
      receiptFooter: undefined,
    })).toBe(false)
  })
})
