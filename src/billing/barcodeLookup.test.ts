import { describe, expect, it } from "vitest"
import { findActiveBarcodeItem } from "./barcodeLookup"

describe("billing barcode lookup", () => {
  const products = [
    { id: "short", barcode: "0123", active: true },
    { id: "long", barcode: "012345", active: true },
    { id: "archived", barcode: "ABC-999", active: false },
  ]

  it("matches the whole barcode and preserves leading zeros", () => {
    expect(findActiveBarcodeItem(products, " 012345\r\n")?.id).toBe("long")
    expect(findActiveBarcodeItem(products, "12345")).toBeUndefined()
    expect(findActiveBarcodeItem(products, "01234")).toBeUndefined()
  })

  it("rejects blank and inactive barcodes", () => {
    expect(findActiveBarcodeItem(products, " ")).toBeUndefined()
    expect(findActiveBarcodeItem(products, "ABC-999")).toBeUndefined()
  })
})
