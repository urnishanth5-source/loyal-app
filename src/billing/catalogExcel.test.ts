import { describe, expect, it } from "vitest"
import { Workbook } from "exceljs"
import {
  MAX_CATALOG_IMPORT_ROWS,
  catalogRecordsForExport,
  catalogRowsFromRecords,
  parseCatalogWorkbook,
} from "./catalogExcel"

describe("catalog Excel import", () => {
  it("tracks only explicitly dated Excel rows and reports invalid dates per row", () => {
    const product = { Name: "Shirt", "HSN/SAC": "6205", MRP: 500, "GST %": 5, Stock: 10 }
    const result = catalogRowsFromRecords([
      product,
      { ...product, "Stock Added Date": "2025-01-02", "Custom: Stock Added Date": "Not a custom field" },
      { ...product, "Stock Added Date": "2025-02-30" },
      { ...product, "Stock Added Date": "9999-01-01" },
    ], [])
    expect(result.rows.map((row) => row.stockAddedDate)).toEqual([undefined, "2025-01-02"])
    expect(result.rows[1].item.customValues).toEqual({})
    expect(result.errors.map(({ sourceRow }) => sourceRow)).toEqual([4, 5])
  })

  it("reads actual Excel date cells without relying on the displayed date format", async () => {
    const workbook = new Workbook()
    const sheet = workbook.addWorksheet("Products")
    sheet.addRow(["Name", "HSN/SAC", "MRP", "GST %", "Stock Added Date"])
    sheet.addRow(["Shirt", "6205", 500, 5, new Date("2025-01-02T00:00:00Z")])
    sheet.getCell("E2").numFmt = "dd/mm/yyyy"
    const buffer = await workbook.xlsx.writeBuffer()
    const result = await parseCatalogWorkbook(buffer as ArrayBuffer, [])
    expect(result.errors).toEqual([])
    expect(result.rows[0].stockAddedDate).toBe("2025-01-02")
  })

  it("supports up to 10,000 rows per workbook", () => {
    expect(MAX_CATALOG_IMPORT_ROWS).toBe(10000)
  })

  it("converts Excel values into catalog items", () => {
    const result = catalogRowsFromRecords(
      [
        {
          "Item ID": "item-1",
          Name: "Cotton Shirt",
          "Item Type": "Product",
          Stock: 12,
          "HSN/SAC": "6205",
          Unit: "piece",
          Barcode: "0012345",
          MRP: 999,
          "GST %": 5,
          "Price Includes Tax": "Yes",
          "Discount Type": "Fixed",
          "Discount Value": 100,
          Active: "Yes",
          "Custom: Season": "Summer",
        },
      ],
      [],
    )

    expect(result.errors).toEqual([])
    expect(result.rows[0].itemId).toBe("item-1")
    expect(result.rows[0].item).toMatchObject({
      name: "Cotton Shirt",
      barcode: "0012345",
      pricePaise: 99900,
      gstRateBps: 500,
      discountType: "fixed",
      discountValue: 10000,
      stockQuantity: 12,
      customValues: { Season: "Summer" },
    })
  })

  it("allows duplicate product names", () => {
    const result = catalogRowsFromRecords(
      [
        { Name: "Shirt", "HSN/SAC": "6205", MRP: 500, "GST %": 5 },
        { Name: "Shirt", "HSN/SAC": "6205", MRP: 700, "GST %": 5 },
      ],
      [],
    )
    expect(result.rows).toHaveLength(2)
    expect(result.errors).toEqual([])
  })

  it("accepts negative stock balances", () => {
    const result = catalogRowsFromRecords(
      [
        {
          Name: "Backordered Shirt",
          "HSN/SAC": "6205",
          MRP: 500,
          "GST %": 5,
          Stock: -3,
        },
      ],
      [],
    )

    expect(result.errors).toEqual([])
    expect(result.rows[0].item.stockQuantity).toBe(-3)
  })

  it("rejects duplicate barcodes within the workbook", () => {
    const result = catalogRowsFromRecords(
      [
        {
          Name: "Shirt A",
          "HSN/SAC": "6205",
          MRP: 500,
          "GST %": 5,
          Barcode: "123",
        },
        {
          Name: "Shirt B",
          "HSN/SAC": "6205",
          MRP: 700,
          "GST %": 5,
          Barcode: "123",
        },
      ],
      [],
    )
    expect(result.rows).toHaveLength(1)
    expect(result.errors[0].error).toContain(
      "Barcode is duplicated in this workbook.",
    )
  })

  it("parses a real xlsx Products worksheet", async () => {
    const workbook = new Workbook()
    const worksheet = workbook.addWorksheet("Products")
    worksheet.addRow(["Name", "HSN/SAC", "MRP", "GST %", "Barcode"])
    worksheet.addRow(["Linen Shirt", "6205", 1299, 12, "000987"])
    const buffer = await workbook.xlsx.writeBuffer()
    const bytes = buffer as unknown as Uint8Array

    const result = await parseCatalogWorkbook(
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
      [],
    )

    expect(result.errors).toEqual([])
    expect(result.rows[0].item).toMatchObject({
      name: "Linen Shirt",
      barcode: "000987",
      pricePaise: 129900,
      gstRateBps: 1200,
    })
  })

  it("requires item IDs for a bulk-edit workbook", async () => {
    const workbook = new Workbook()
    const worksheet = workbook.addWorksheet("Products")
    worksheet.addRow(["Name", "HSN/SAC", "MRP", "GST %"])
    worksheet.addRow(["Linen Shirt", "6205", 1299, 12])
    const buffer = await workbook.xlsx.writeBuffer()
    const bytes = buffer as unknown as Uint8Array

    const result = await parseCatalogWorkbook(
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
      [],
      true,
    )

    expect(result.rows).toEqual([])
    expect(result.errors[0].error).toContain("Item ID is required")
  })
})

describe("catalog Excel export", () => {
  it("exports import-compatible values and all stored custom fields", () => {
    const result = catalogRecordsForExport(
      [
        {
          id: "item-1",
          businessId: 1,
          itemType: "product",
          name: "Cotton Shirt",
          brand: "Perklyn",
          category: "Shirts",
          sku: "SKU-001",
          barcode: "0012345",
          hsnSac: "6205",
          unit: "piece",
          pricePaise: 99950,
          gstRateBps: 500,
          priceIncludesTax: true,
          stockQuantity: 12,
          customValues: { Season: "Summer", Material: "Cotton" },
          discountType: "fixed",
          discountValue: 10000,
          active: false,
        },
      ],
      ["Season"],
    )

    expect(result.customFields).toEqual(["Season", "Material"])
    expect(result.records[0]).toMatchObject({
      Name: "Cotton Shirt",
      Barcode: "0012345",
      MRP: 999.5,
      "GST %": 5,
      "Price Includes Tax": "Yes",
      "Discount Type": "Fixed",
      "Discount Value": 100,
      Active: "No",
      "Custom: Season": "Summer",
      "Custom: Material": "Cotton",
    })
  })
})
