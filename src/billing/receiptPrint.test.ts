import { describe, expect, it } from "vitest"
import {
  buildThermalReceiptHtml,
  thermalReceiptFormats,
  type ThermalInvoiceReceiptData,
} from "./receiptPrint"
import type { CalculatedLine } from "./types"

const line = (patch: Partial<CalculatedLine> = {}): CalculatedLine => ({
  id: "line-1",
  itemType: "product",
  name: "Cotton shirt",
  hsnSac: "6205",
  unit: "unit",
  quantity: 2,
  unitPricePaise: 50000,
  gstRateBps: 500,
  priceIncludesTax: true,
  lineDiscountPaise: 5000,
  lineNumber: 1,
  grossBeforeDiscountPaise: 100000,
  allocatedCartDiscountPaise: 5000,
  taxablePaise: 85714,
  cgstPaise: 2143,
  sgstPaise: 2143,
  igstPaise: 0,
  totalPaise: 90000,
  ...patch,
})

const receipt = (
  patch: Partial<ThermalInvoiceReceiptData> = {},
): ThermalInvoiceReceiptData => ({
  seller: {
    legalName: "Example Store",
    gstin: "33ABCDE1234F1Z5",
    addressLine1: "1 Main Road",
    city: "Chennai",
    stateName: "Tamil Nadu",
    postalCode: "600001",
  },
  invoiceNumber: "INV/2026-27/000001",
  createdAt: "2026-10-28T10:30:00.000Z",
  status: "paid",
  placeOfSupplyCode: "33",
  customerName: "Test Customer",
  customerPhone: "+919876543210",
  totals: {
    lines: [line()],
    subtotalPaise: 100000,
    purchaseSubtotalPaise: 100000,
    returnSubtotalPaise: 0,
    lineDiscountPaise: 5000,
    cartDiscountPaise: 5000,
    taxablePaise: 85714,
    cgstPaise: 2143,
    sgstPaise: 2143,
    igstPaise: 0,
    totalPaise: 90000,
  },
  payments: [
    { id: "cash", mode: "cash", amountPaise: 40000 },
    { id: "upi", mode: "upi", amountPaise: 50000, reference: "UPI-123" },
  ],
  pointsAwarded: 90,
  pointsReversed: 0,
  footerNote: "Please retain this bill for exchanges.",
  ...patch,
})

describe("thermal receipt", () => {
  it("prints the coupon separately from the manual bill discount", () => {
    const data = receipt()
    data.totals.couponDiscountPaise = 2000
    const html = buildThermalReceiptHtml(data, 58)
    expect(html).toMatch(/Bill discount<\/span><strong>[^<]*₹30\.00/)
    expect(html).toMatch(/Coupon discount<\/span><strong>[^<]*₹20\.00/)
  })
  it("shows money already received and the remaining amount on a split Pay Later bill", () => {
    for (const width of [58, 80] as const) {
      const html = buildThermalReceiptHtml(receipt({
        amountDuePaise: 50000,
        payments: [{ id: "first-part", mode: "cash", amountPaise: 40000 }],
      }), width)
      expect(html).toContain("BALANCE DUE · PAY LATER")
      expect(html).toContain("CASH")
      expect(html).toContain("₹400.00")
      expect(html).toContain("Amount due")
      expect(html).toContain("₹500.00")
    }
  })
  it("prints the outstanding balance on Pay Later invoices without showing a payment", () => {
    for (const width of [58, 80] as const) {
      const html = buildThermalReceiptHtml(receipt({ amountDuePaise: 90000, payments: [] }), width)
      expect(html).toContain("UNPAID · PAY LATER")
      expect(html).toContain("Amount due")
      expect(html).toContain("INV/2026-27/000001")
      expect(html).not.toContain("Not recorded")
    }
  })
  it.each(thermalReceiptFormats)("uses $label for an unpaid estimate without invoice or payment data", ({ id }) => {
    const html = buildThermalReceiptHtml({ ...receipt(), kind: "estimate" }, id)
    expect(html).toContain(`max-width: ${id === 58 ? 58 : 80}mm`)
    expect(html).toContain("@page { size: auto; margin: 0; }")
    expect(html).toMatch(/@media print \{[\s\S]*?body \{ width: 100%; max-width: none; padding: 1\.5mm; \}/)
    expect(html).toContain("PRICE ESTIMATE")
    expect(html).toContain("UNPAID · NOT A TAX INVOICE")
    expect(html).toContain("Cotton shirt")
    expect(html).toContain("Bill discount")
    expect(html).toContain("CGST")
    expect(html).toContain("Estimated total")
    expect(html).toContain("No payment recorded")
    expect(html).not.toContain('<h2 class="tax-title">TAX INVOICE</h2>')
    expect(html).not.toContain("INV/2026-27/000001")
    expect(html).not.toContain("UPI-123")
    expect(html).not.toContain("Points awarded")
  })

  it("uses the pre-barcode typography on Old 80 mm while keeping the full-width print layout", () => {
    expect(thermalReceiptFormats.map(({ id }) => id)).toEqual([80, 58, "old-80"])
    const html = buildThermalReceiptHtml(receipt(), "old-80")
    expect(html).toMatch(/body \{[^}]*font-family: ui-monospace[^}]*font-size: 11px/)
    expect(html).toContain("h1 { font-size: 17px")
    expect(html).toMatch(/\.item-detail \{[^}]*font-size: 10px/)
    expect(html).toMatch(/\.item-barcode \{[^}]*font-size: 10px; font-weight: 400/)
    expect(html).toMatch(/\.grand-total \{[^}]*font-size: 15px/)
    expect(html).toContain("max-width: 80mm")
    expect(html).toMatch(/@media print \{[\s\S]*?body \{ width: 100%; max-width: none;/)
  })

  it("renders a full 80 mm GST receipt", () => {
    const html = buildThermalReceiptHtml(receipt(), 80)
    expect(html).toMatch(/body \{[^}]*font-size: 9\.5pt/)
    expect(html).toContain("TAX INVOICE")
    expect(html).toContain("Normal purchase MRP")
    expect(html).toContain("Item discount")
    expect(html).toContain("Bill discount")
    expect(html).toContain("CGST")
    expect(html).toContain("UPI-123")
    expect(html).toContain("Points awarded: 90")
    expect(html).toContain("Please retain this bill for exchanges.")
  })

  it("uses the narrow item layout for 58 mm receipts", () => {
    const html = buildThermalReceiptHtml(receipt(), 58)
    expect(html).toMatch(/body \{[^}]*font-size: 9pt/)
    expect(html).toContain(".item-detail span:first-child")
    expect(html).toContain("Cotton shirt")
  })

  it.each(thermalReceiptFormats)("prints barcode values as text on $label invoices and estimates", ({ id }) => {
    const data = receipt()
    data.totals.lines = [
      line({ catalogItemId: "shirt" }),
      line({ id: "second", name: "Belt", catalogItemId: "belt" }),
      line({ id: "third", name: "Custom item" }),
    ]
    const catalogBarcodes = new Map([["shirt", "0123456789012"], ["belt", "BELT-42"]])
    for (const kind of ["invoice", "estimate"] as const) {
      const html = buildThermalReceiptHtml({ ...data, kind, catalogBarcodes }, id)
      const items = html.split('<section class="item">').slice(1)
      expect(items[0]).toMatch(/Cotton shirt[\s\S]*<div class="item-barcode">Barcode: 0123456789012<\/div>/)
      expect(items[1]).toMatch(/Belt[\s\S]*<div class="item-barcode">Barcode: BELT-42<\/div>/)
      expect(items[2]).not.toContain("Barcode:")
      expect(html).not.toContain("<svg")
    }
  })

  it("escapes barcode text", () => {
    const data = receipt()
    data.totals.lines = [line({ catalogItemId: "shirt" })]
    const html = buildThermalReceiptHtml({ ...data, catalogBarcodes: new Map([["shirt", "<CODE>".repeat(10)]]) }, 58)
    expect(html).toContain("Barcode: &lt;CODE&gt;")
    expect(html).not.toContain("<svg")
  })

  it("omits zero-value optional totals", () => {
    const data = receipt()
    data.totals.lineDiscountPaise = 0
    data.totals.cartDiscountPaise = 0
    data.totals.cgstPaise = 0
    data.totals.sgstPaise = 0
    const html = buildThermalReceiptHtml(data, 80)
    expect(html).not.toContain("Item discount")
    expect(html).not.toContain("Bill discount")
    expect(html).not.toContain(">CGST<")
    expect(html).not.toContain(">SGST<")
  })

  it("shows refund and credit-note details", () => {
    const html = buildThermalReceiptHtml(
      receipt({
        status: "refunded",
        refundedPaise: 90000,
        pointsReversed: 90,
        creditNoteNumbers: ["CN/2026-27/000001"],
      }),
      80,
    )
    expect(html).toContain("REFUNDED")
    expect(html).toContain("Refunded")
    expect(html).toContain("CN/2026-27/000001")
    expect(html).toContain("Points reversed: 90")
  })

  it("escapes untrusted receipt text", () => {
    const html = buildThermalReceiptHtml(
      receipt({
        seller: {
          ...receipt().seller,
          legalName: '<script>alert("seller")</script>',
        },
        customerName: "<img src=x onerror=alert(1)>",
        totals: {
          ...receipt().totals,
          lines: [line({ name: "Shirt & <b>more</b>" })],
        },
        payments: [
          {
            id: "upi",
            mode: "upi",
            amountPaise: 90000,
            reference: '"><script>alert(1)</script>',
          },
        ],
        footerNote: "Keep this bill.\nNo <returns> without it.",
      }),
      80,
    )
    expect(html).not.toContain("<script>alert")
    expect(html).not.toContain("<img src=x")
    expect(html).toContain("&lt;script&gt;")
    expect(html).toContain("Shirt &amp; &lt;b&gt;more&lt;/b&gt;")
    expect(html).toContain("Keep this bill.\nNo &lt;returns&gt; without it.")
  })
})
