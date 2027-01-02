import { Workbook } from "exceljs"
import type { CatalogItem, GstRateBps } from "./types"
import { parseStockAddedDate } from "../../supabase/functions/server/stock_movement_rules"

export const MAX_CATALOG_IMPORT_ROWS = 10000

export type CatalogImportRow = {
  sourceRow: number
  source: Record<string, unknown>
  itemId?: string
  stockAddedDate?: string
  item: Omit<CatalogItem, "id" | "businessId">
}

export type CatalogImportError = {
  sourceRow: number
  source: Record<string, unknown>
  error: string
}

export type CatalogImportResult = {
  rows: CatalogImportRow[]
  errors: CatalogImportError[]
}

const baseHeaders = [
  "Name",
  "Item Type",
  "Brand",
  "Design",
  "Size",
  "Category",
  "Stock",
  "Stock Added Date",
  "HSN/SAC",
  "Unit",
  "SKU",
  "Barcode",
  "MRP",
  "Cost Price",
  "GST %",
  "Price Includes Tax",
  "Discount Type",
  "Discount Value",
  "Active",
]

const uniqueCustomFields = (items: CatalogItem[], customFields: string[]) =>
  [...customFields, ...items.flatMap((item) => Object.keys(item.customValues))]
    .map((field) => field.trim())
    .filter(
      (field, index, fields) =>
        Boolean(field) &&
        field.toLowerCase() !== "stock added date" &&
        fields.findIndex(
          (candidate) => candidate.toLowerCase() === field.toLowerCase(),
        ) === index,
    )

export function catalogRecordsForExport(
  items: CatalogItem[],
  customFields: string[],
) {
  const exportCustomFields = uniqueCustomFields(items, customFields)
  return {
    customFields: exportCustomFields,
    records: items.map((item) => ({
      Name: item.name,
      "Item Type": item.itemType === "service" ? "Service" : "Product",
      Brand: item.brand ?? "",
      Design: item.design ?? "",
      Size: item.size ?? "",
      Category: item.category ?? "",
      Stock: item.stockQuantity ?? "",
      "HSN/SAC": item.hsnSac,
      Unit: item.unit,
      SKU: item.sku ?? "",
      Barcode: item.barcode ?? "",
      MRP: item.pricePaise / 100,
      "Cost Price":
        item.costPricePaise == null ? "" : item.costPricePaise / 100,
      "GST %": item.gstRateBps / 100,
      "Price Includes Tax": item.priceIncludesTax ? "Yes" : "No",
      "Discount Type":
        item.discountType === "none"
          ? "None"
          : item.discountType === "percent"
            ? "Percent"
            : "Fixed",
      "Discount Value":
        item.discountType === "fixed"
          ? item.discountValue / 100
          : item.discountValue,
      Active: item.active ? "Yes" : "No",
      ...Object.fromEntries(
        exportCustomFields.map((field) => [
          `Custom: ${field}`,
          Object.entries(item.customValues).find(
            ([key]) => key.toLowerCase() === field.toLowerCase(),
          )?.[1] ?? "",
        ]),
      ),
    })),
  }
}

const supportedGstRates = new Set([0, 5, 12, 18, 28])

const text = (value: unknown) => String(value ?? "").trim()

const numberValue = (value: unknown) => {
  if (typeof value === "number") return value
  const cleaned = text(value)
    .replaceAll(",", "")
    .replace(/[₹%]/g, "")
  return cleaned === "" ? Number.NaN : Number(cleaned)
}

const booleanValue = (value: unknown, fallback: boolean) => {
  const normalized = text(value).toLowerCase()
  if (!normalized) return fallback
  if (["yes", "true", "1", "y"].includes(normalized)) return true
  if (["no", "false", "0", "n"].includes(normalized)) return false
  return fallback
}

const normalizedRecord = (source: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(source).map(([key, value]) => [
      key.trim().toLowerCase(),
      value,
    ]),
  )

const field = (record: Record<string, unknown>, header: string) =>
  record[header.toLowerCase()]

export function catalogRowsFromRecords(
  records: Record<string, unknown>[],
  customFields: string[],
): CatalogImportResult {
  const rows: CatalogImportRow[] = []
  const errors: CatalogImportError[] = []
  const workbookBarcodes = new Set<string>()

  records.forEach((source, index) => {
    const sourceRow = index + 2
    const record = normalizedRecord(source)
    const discoveredCustomFields = Object.keys(source)
      .map((header) => header.match(/^custom\s*:\s*(.+)$/i)?.[1]?.trim())
      .filter((header): header is string => Boolean(header))
    const rowCustomFields = [...customFields, ...discoveredCustomFields]
      .filter(
        (customField, fieldIndex, fields) =>
          customField.toLowerCase() !== "stock added date" &&
          fields.findIndex(
            (candidate) =>
              candidate.toLowerCase() === customField.toLowerCase(),
          ) === fieldIndex,
      )
      .slice(0, 12)
    const name = text(field(record, "Name"))
    const hsnSac = text(field(record, "HSN/SAC"))
    const barcode = text(field(record, "Barcode"))
    const itemTypeValue = text(field(record, "Item Type")).toLowerCase()
    const itemType = itemTypeValue === "service" ? "service" : "product"
    const mrp = numberValue(field(record, "MRP"))
    const costText = text(field(record, "Cost Price"))
    const costPrice = costText ? numberValue(field(record, "Cost Price")) : null
    const gstPercent = numberValue(field(record, "GST %"))
    const stockText = text(field(record, "Stock"))
    const stockQuantity = stockText ? numberValue(field(record, "Stock")) : null
    const discountTypeValue = text(field(record, "Discount Type")).toLowerCase()
    const discountType = ["percent", "fixed"].includes(discountTypeValue)
      ? discountTypeValue as "percent" | "fixed"
      : "none"
    const rawDiscount =
      discountType === "none" ? 0 : numberValue(field(record, "Discount Value"))
    const rowErrors: string[] = []
    let stockAddedDate: string | null = null
    try {
      const input = field(record, "Stock Added Date")
      stockAddedDate = parseStockAddedDate(input instanceof Date && Number.isFinite(input.getTime())
        ? input.toISOString().slice(0, 10)
        : input)
    } catch (error) {
      rowErrors.push(error instanceof Error ? error.message : "Invalid Stock Added Date.")
    }

    if (!name) rowErrors.push("Name is required.")
    if (!hsnSac) rowErrors.push("HSN/SAC is required.")
    if (!Number.isFinite(mrp) || mrp < 0)
      rowErrors.push("MRP must be zero or more.")
    if (costPrice != null && (!Number.isFinite(costPrice) || costPrice < 0))
      rowErrors.push("Cost Price must be blank or zero or more.")
    if (!supportedGstRates.has(gstPercent))
      rowErrors.push("GST % must be 0, 5, 12, 18, or 28.")
    if (
      itemTypeValue &&
      itemTypeValue !== "product" &&
      itemTypeValue !== "service"
    )
      rowErrors.push("Item Type must be Product or Service.")
    if (stockQuantity != null && !Number.isFinite(stockQuantity))
      rowErrors.push("Stock must be blank or a number.")
    if (
      discountTypeValue &&
      !["none", "percent", "fixed"].includes(discountTypeValue)
    )
      rowErrors.push("Discount Type must be None, Percent, or Fixed.")
    if (
      discountType !== "none" &&
      (!Number.isFinite(rawDiscount) || rawDiscount < 0)
    )
      rowErrors.push("Discount Value must be zero or more.")
    if (discountType === "percent" && rawDiscount > 100)
      rowErrors.push("Percentage discount cannot exceed 100.")
    if (barcode && workbookBarcodes.has(barcode))
      rowErrors.push("Barcode is duplicated in this workbook.")
    if (barcode) workbookBarcodes.add(barcode)

    if (rowErrors.length > 0) {
      errors.push({ sourceRow, source, error: rowErrors.join(" ") })
      return
    }

    rows.push({
      sourceRow,
      source,
      itemId: text(field(record, "Item ID")),
      ...(stockAddedDate ? { stockAddedDate } : {}),
      item: {
        itemType,
        name,
        brand: text(field(record, "Brand")),
        design: text(field(record, "Design")),
        size: text(field(record, "Size")),
        category: text(field(record, "Category")),
        stockQuantity,
        hsnSac,
        unit: text(field(record, "Unit")) || "unit",
        sku: text(field(record, "SKU")),
        barcode,
        pricePaise: Math.round(mrp * 100),
        costPricePaise: costPrice == null ? null : Math.round(costPrice * 100),
        gstRateBps: (gstPercent * 100) as GstRateBps,
        priceIncludesTax: booleanValue(
          field(record, "Price Includes Tax"),
          true,
        ),
        discountType,
        discountValue:
          discountType === "fixed"
            ? Math.round(rawDiscount * 100)
            : rawDiscount,
        active: booleanValue(field(record, "Active"), true),
        customValues: Object.fromEntries(
          rowCustomFields.map((customField) => [
            customField,
            text(field(record, `Custom: ${customField}`)),
          ]),
        ),
      },
    })
  })

  return { rows, errors }
}

const workbookCellValue = (value: unknown, textValue: string) => {
  if (value == null) return ""
  if (typeof value === "object") return textValue
  return value
}

const downloadWorkbook = async (workbook: Workbook, fileName: string) => {
  const buffer = await workbook.xlsx.writeBuffer()
  const blob = new Blob([buffer as BlobPart], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  URL.revokeObjectURL(url)
}

export async function parseCatalogWorkbook(
  buffer: ArrayBuffer,
  customFields: string[],
  requireItemIds = false,
) {
  const workbook = new Workbook()
  await workbook.xlsx.load(buffer as never)
  const worksheet = workbook.getWorksheet("Products") ?? workbook.worksheets[0]
  if (!worksheet) throw new Error("The Excel workbook has no worksheets.")
  const headers: string[] = []
  worksheet.getRow(1).eachCell({ includeEmpty: true }, (cell, column) => {
    headers[column - 1] = cell.text.trim()
  })
  const records: Record<string, unknown>[] = []
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return
    const record = Object.fromEntries(
      headers
        .map((header, index) => {
          const cell = row.getCell(index + 1)
          const value = header.toLowerCase() === "stock added date" && cell.value instanceof Date
            ? cell.value.toISOString().slice(0, 10)
            : workbookCellValue(cell.value, cell.text)
          return [header, value] as const
        })
        .filter(([header]) => Boolean(header)),
    )
    if (Object.values(record).some((value) => text(value))) records.push(record)
  })
  if (records.length === 0)
    throw new Error("The Excel workbook has no product rows.")
  if (records.length > MAX_CATALOG_IMPORT_ROWS)
    throw new Error("Import up to 10,000 products at a time.")
  const result = catalogRowsFromRecords(records, customFields)
  if (!requireItemIds) return result
  const rows: CatalogImportRow[] = []
  const errors = [...result.errors]
  result.rows.forEach((row) => {
    if (row.itemId) {
      rows.push(row)
      return
    }
    errors.push({
      sourceRow: row.sourceRow,
      source: row.source,
      error:
        "Item ID is required. Use the downloaded bulk-edit workbook and do not change the Item ID column.",
    })
  })
  return { rows, errors }
}

export async function downloadCatalogTemplate(customFields: string[]) {
  const headers = [
    ...baseHeaders,
    ...customFields.map((field) => `Custom: ${field}`),
  ]
  const workbook = new Workbook()
  const productSheet = workbook.addWorksheet("Products", {
    views: [{ state: "frozen", ySplit: 1 }],
  })
  productSheet.addRow(headers)
  productSheet.getRow(1).font = { bold: true }
  productSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  }
  productSheet.columns.forEach((column, index) => {
    column.width = Math.max(12, Math.min(28, headers[index].length + 2))
  })
  const instructions = [
    ["Catalog bulk import instructions"],
    ["Use the Products sheet and keep the header names unchanged."],
    ["Required columns", "Name, HSN/SAC, MRP, GST %"],
    ["Item Type", "Product or Service; blank defaults to Product"],
    ["GST %", "0, 5, 12, 18, or 28"],
    ["Cost Price", "Optional; used only for stock valuation in Accounts"],
    ["Price Includes Tax / Active", "Yes or No; blank defaults to Yes"],
    ["Discount Type", "None, Percent, or Fixed"],
    ["Discount Value", "Percentage number or fixed rupee amount per unit"],
    [
      "Stock",
      "Leave blank when stock is not tracked; negative balances are allowed",
    ],
    ["Barcode", "Format this Excel column as Text to preserve leading zeros"],
    ["Stock Added Date", "Optional YYYY-MM-DD. Only dated stock additions enter the stock movement reports."],
    ["Maximum rows", "10,000 products per import"],
  ]
  const instructionSheet = workbook.addWorksheet("Instructions")
  instructions.forEach((row) => instructionSheet.addRow(row))
  instructionSheet.getRow(1).font = { bold: true, size: 14 }
  instructionSheet.getColumn(1).width = 32
  instructionSheet.getColumn(2).width = 64
  await downloadWorkbook(workbook, "perklyn-catalog-template.xlsx")
}

export async function downloadCatalogExport(
  items: CatalogItem[],
  customFields: string[],
) {
  const { customFields: exportCustomFields, records } = catalogRecordsForExport(
    items,
    customFields,
  )
  const headers = [
    ...baseHeaders,
    ...exportCustomFields.map((field) => `Custom: ${field}`),
  ]
  const workbook = new Workbook()
  const sheet = workbook.addWorksheet("Products", {
    views: [{ state: "frozen", ySplit: 1 }],
  })
  sheet.addRow(headers)
  records.forEach((record) =>
    sheet.addRow(
      headers.map((header) => record[(header as keyof typeof record)]),
    ),
  )
  const headerRow = sheet.getRow(1)
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } }
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF20352F" },
  }
  headerRow.alignment = { vertical: "middle" }
  headerRow.height = 24
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  }
  sheet.columns.forEach((column, index) => {
    const header = headers[index]
    const contentWidth = records.reduce(
      (width, record) =>
        Math.max(
          width,
          String(record[(header as keyof typeof record)] ?? "").length,
        ),
      header.length,
    )
    column.width = Math.max(12, Math.min(36, contentWidth + 2))
    if (header === "SKU" || header === "Barcode" || header === "HSN/SAC") {
      column.numFmt = "@"
    }
    if (header === "MRP" || header === "Cost Price") {
      column.numFmt = "₹#,##0.00"
    }
    if (header === "Discount Value") column.numFmt = "#,##0.00"
  })
  const date = new Date().toISOString().slice(0, 10)
  await downloadWorkbook(workbook, `perklyn-catalog-${date}.xlsx`)
}

export async function downloadCatalogEditWorkbook(
  items: CatalogItem[],
  customFields: string[],
) {
  const { customFields: exportCustomFields, records } = catalogRecordsForExport(
    items,
    customFields,
  )
  const headers = [
    "Item ID",
    ...baseHeaders,
    ...exportCustomFields.map((field) => `Custom: ${field}`),
  ]
  const workbook = new Workbook()
  const sheet = workbook.addWorksheet("Products", {
    views: [{ state: "frozen", ySplit: 1, xSplit: 1 }],
  })
  sheet.addRow(headers)
  records.forEach((record, index) =>
    sheet.addRow([
      items[index].id,
      ...headers
        .slice(1)
        .map((header) => record[(header as keyof typeof record)]),
    ]),
  )
  const headerRow = sheet.getRow(1)
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } }
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF20352F" },
  }
  headerRow.height = 24
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  }
  sheet.columns.forEach((column, index) => {
    const header = headers[index]
    column.width =
      header === "Item ID"
        ? 38
        : Math.max(
            12,
            Math.min(
              36,
              records.reduce(
                (width, record) =>
                  Math.max(
                    width,
                    String(record[(header as keyof typeof record)] ?? "")
                      .length,
                  ),
                header.length,
              ) + 2,
            ),
          )
    if (
      header === "Item ID" ||
      header === "SKU" ||
      header === "Barcode" ||
      header === "HSN/SAC"
    )
      column.numFmt = "@"
    if (header === "MRP") column.numFmt = "₹#,##0.00"
    if (header === "Discount Value") column.numFmt = "#,##0.00"
  })
  const instructions = workbook.addWorksheet("Instructions")
  ;[
    ["Catalog bulk-edit instructions"],
    ["Edit values only in the Products sheet, then import this same file."],
    ["Do not edit, remove, or reuse Item ID values."],
    ["Deleting a row does not delete that catalog item."],
    ["Stock Added Date", "Enter YYYY-MM-DD only for a stock increase you want to track. Leave other rows blank."],
    ["Keep the header names unchanged."],
    ["Maximum rows", "10,000 items per import"],
  ].forEach((row) => instructions.addRow(row))
  instructions.getRow(1).font = { bold: true, size: 14 }
  instructions.getColumn(1).width = 50
  instructions.getColumn(2).width = 50
  const date = new Date().toISOString().slice(0, 10)
  await downloadWorkbook(workbook, `perklyn-catalog-bulk-edit-${date}.xlsx`)
}

export async function downloadCatalogErrorWorkbook(
  errors: CatalogImportError[],
  originalFileName: string,
) {
  if (errors.length === 0) return
  const sourceHeaders = Array.from(
    new Set(errors.flatMap((item) => Object.keys(item.source))),
  )
  const headers = ["Source Row", ...sourceHeaders, "Error"]
  const workbook = new Workbook()
  const sheet = workbook.addWorksheet("Import errors", {
    views: [{ state: "frozen", ySplit: 1 }],
  })
  sheet.addRow(headers)
  sheet.getRow(1).font = { bold: true }
  errors.forEach((item) =>
    sheet.addRow([
      item.sourceRow,
      ...sourceHeaders.map((header) => item.source[header] ?? ""),
      item.error,
    ]),
  )
  sheet.columns.forEach((column, index) => {
    const header = headers[index]
    column.width =
      header === "Error" ? 60 : Math.max(12, Math.min(28, header.length + 2))
  })
  const baseName = originalFileName.replace(/\.xlsx$/i, "") || "catalog"
  await downloadWorkbook(workbook, `${baseName}-errors.xlsx`)
}
