import { formatInr } from "./calculations"
import type { BillingPayment, BillingTotals } from "./types"

export const thermalReceiptFormats = [
  { id: 80, label: "80 mm" },
  { id: 58, label: "58 mm" },
  { id: "old-80", label: "Old 80 mm" },
] as const
export type ThermalReceiptFormat = typeof thermalReceiptFormats[number]["id"]

export type ThermalReceiptSeller = {
  legalName: string
  gstin?: string
  addressLine1: string
  addressLine2?: string
  city: string
  stateName: string
  postalCode: string
}

type ThermalReceiptBase = {
  seller: ThermalReceiptSeller
  createdAt: string
  placeOfSupplyCode?: string
  customerName?: string
  customerPhone?: string
  totals: BillingTotals
  catalogBarcodes?: ReadonlyMap<string, string>
  footerNote?: string
}

export type ThermalInvoiceReceiptData = ThermalReceiptBase & {
  kind?: "invoice"
  invoiceNumber: string
  status: "paid" | "partially_refunded" | "refunded"
  amountDuePaise?: number
  payments: BillingPayment[]
  pointsAwarded: number
  pointsReversed: number
  refundedPaise?: number
  creditNoteNumbers?: string[]
}

export type ThermalReceiptData = ThermalInvoiceReceiptData | (ThermalReceiptBase & { kind: "estimate" })

const escapeHtml = (value: unknown) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;")

const formatQuantity = (value: number) =>
  Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 })

const maskPhone = (phone?: string) => {
  if (!phone) return ""
  const digits = phone.replace(/\D/g, "")
  if (digits.length <= 4) return digits
  return `${"•".repeat(Math.min(6, digits.length - 4))}${digits.slice(-4)}`
}

const moneyRow = (
  label: string,
  value: number,
  className = "",
) => `<div class="money-row ${className}">
  <span>${escapeHtml(label)}</span><strong>${escapeHtml(formatInr(value))}</strong>
</div>`

export function buildThermalReceiptHtml(
  data: ThermalReceiptData,
  format: ThermalReceiptFormat,
) {
  const isClassic = format === "old-80"
  const width = isClassic ? 80 : format
  const isNarrow = width === 58
  const isEstimate = data.kind === "estimate"
  const address = [
    data.seller.addressLine1,
    data.seller.addressLine2,
    [data.seller.city, data.seller.stateName, data.seller.postalCode]
      .filter(Boolean)
      .join(" "),
  ].filter(Boolean)
  const invoiceDate = new Date(data.createdAt)
  const formattedDate = Number.isNaN(invoiceDate.getTime())
    ? data.createdAt
    : invoiceDate.toLocaleString("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
      })
  const status =
    isEstimate
      ? '<div class="status">UNPAID · NOT A TAX INVOICE</div>'
      : data.amountDuePaise
      ? `<div class="status">${data.payments.length ? "BALANCE DUE" : "UNPAID"} · PAY LATER</div>`
      : data.status === "paid"
      ? ""
      : `<div class="status">${escapeHtml(data.status.replace("_", " ").toUpperCase())}</div>`
  const customer = data.customerName || "Walk-in"
  const phone = maskPhone(data.customerPhone)
  const itemRows = data.totals.lines
    .map((line) => {
      const barcode = line.catalogItemId ? data.catalogBarcodes?.get(line.catalogItemId)?.trim() : undefined
      return `<section class="item">
        <div class="item-name">${line.lineType === "return" ? "RETURN · " : ""}${escapeHtml(line.name)}</div>
        <div class="item-detail">
          <span>HSN ${escapeHtml(line.hsnSac)} · GST ${escapeHtml(line.gstRateBps / 100)}%</span>
          <span>${escapeHtml(formatQuantity(line.quantity))} ${escapeHtml(line.unit)} × ${escapeHtml(formatInr(line.unitPricePaise))}</span>
          <strong>${escapeHtml(formatInr(line.totalPaise))}</strong>
        </div>
        ${barcode ? `<div class="item-barcode">Barcode: ${escapeHtml(barcode)}</div>` : ""}
      </section>`
    })
    .join("")
  const totalRows = [
    moneyRow("Normal purchase MRP", data.totals.purchaseSubtotalPaise),
    data.totals.returnSubtotalPaise
      ? moneyRow("Return amount", -data.totals.returnSubtotalPaise)
      : "",
    data.totals.lineDiscountPaise
      ? moneyRow("Item discount", -data.totals.lineDiscountPaise)
      : "",
    data.totals.cartDiscountPaise > (data.totals.couponDiscountPaise ?? 0)
      ? moneyRow("Bill discount", -(data.totals.cartDiscountPaise - (data.totals.couponDiscountPaise ?? 0)))
      : "",
    data.totals.couponDiscountPaise
      ? moneyRow("Coupon discount", -data.totals.couponDiscountPaise)
      : "",
    moneyRow("Taxable amount", data.totals.taxablePaise),
    data.totals.cgstPaise ? moneyRow("CGST", data.totals.cgstPaise) : "",
    data.totals.sgstPaise ? moneyRow("SGST", data.totals.sgstPaise) : "",
    data.totals.igstPaise ? moneyRow("IGST", data.totals.igstPaise) : "",
    moneyRow(isEstimate ? "Estimated total" : "Net total", data.totals.totalPaise, "grand-total"),
  ].join("")
  const paymentRows = (isEstimate ? [] : data.payments)
    .map(
      (payment) => `<div class="payment-row">
        <span>${escapeHtml(payment.mode.toUpperCase())}${
          payment.reference
            ? `<small>${escapeHtml(payment.reference)}</small>`
            : ""
        }</span>
        <strong>${escapeHtml(formatInr(payment.amountPaise))}</strong>
      </div>`,
    )
    .join("")
  const refundSection =
    isEstimate || data.status === "paid"
      ? ""
      : `<section class="refund">
          ${moneyRow("Refunded", Number(data.refundedPaise ?? 0))}
          ${
            data.creditNoteNumbers?.length
              ? `<div>Credit note${
                  data.creditNoteNumbers.length > 1 ? "s" : ""
                }: ${data.creditNoteNumbers.map(escapeHtml).join(", ")}</div>`
              : ""
          }
        </section>`

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>${isEstimate ? "Price estimate" : escapeHtml(data.invoiceNumber)}</title>
  <style>
    @page { size: auto; margin: 0; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; color: #000; background: #fff; }
    body {
      width: 100%;
      font-family: ${isClassic ? 'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace' : 'Arial, "Noto Sans", "Segoe UI", sans-serif'};
      font-size: ${isClassic ? "11px" : isNarrow ? "9pt" : "9.5pt"};
      font-weight: 400;
      line-height: ${isClassic ? 1.35 : 1.3};
      overflow-wrap: anywhere;
      font-variant-numeric: tabular-nums;
    }
    @media screen {
      body { max-width: ${width}mm; margin-inline: auto; padding: 3mm 1.5mm; }
    }
    @media print {
      /* The printer driver sets the roll size. Fill its page box, not the preview width. */
      body { width: 100%; max-width: none; padding: 1.5mm; }
    }
    h1, h2, p { margin: 0; }
    header { text-align: center; }
    h1 { font-size: ${isClassic ? "17px" : isNarrow ? "11pt" : "12pt"}; line-height: 1.2; }
    .address { margin-top: 3px; }
    .tax-title { margin-top: ${isClassic ? 7 : 5}px; font-size: ${
      isClassic ? "13px" : isNarrow ? "9pt" : "10pt"
    }; letter-spacing: .08em; }
    .gstin { margin-top: 3px; font-weight: 700; }
    .separator { margin: ${isClassic ? 7 : 5}px 0; border-top: 1px dashed #000; }
    .meta { display: grid; gap: 2px; }
    .meta-row, .money-row, .payment-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 7px;
    }
    .meta-row > *, .money-row > *, .payment-row > * { min-width: 0; }
    .meta-row strong, .money-row strong, .payment-row strong { text-align: right; }
    .status {
      margin: 6px 0;
      padding: 3px;
      border: 1px solid #000;
      text-align: center;
      font-weight: 800;
      letter-spacing: .08em;
    }
    .items-head {
      display: flex;
      justify-content: space-between;
      margin-bottom: 3px;
      font-weight: 800;
      text-transform: uppercase;
    }
    .item { padding: 4px 0; border-top: 1px solid #000; break-inside: avoid; }
    .item:first-of-type { border-top: 0; }
    .item-name { font-weight: ${isClassic ? 800 : 700}; }
    .item-detail {
      display: grid;
      grid-template-columns: ${isClassic ? "minmax(0, 1.25fr) minmax(0, 1fr) minmax(0, auto)" : "minmax(0, 1fr) minmax(0, auto)"};
      gap: 2px 7px;
      margin-top: 2px;
      ${isClassic ? "color: #111; font-size: 10px;" : ""}
    }
    ${isClassic ? "" : ".item-detail span:first-child { grid-column: 1 / -1; }"}
    .item-detail strong { text-align: right; }
    .item-barcode { margin-top: 2px; font-size: ${isClassic ? "10px" : "9pt"}; font-weight: 400; }
    .totals, .payments { display: grid; gap: 2px; }
    .grand-total {
      margin-top: 4px;
      padding-top: 5px;
      border-top: 1px dashed #000;
      font-size: ${isClassic ? "15px" : isNarrow ? "10pt" : "11pt"};
      font-weight: ${isClassic ? 800 : 700};
    }
    .section-title { margin-bottom: 3px; font-weight: 800; text-transform: uppercase; }
    .payment-row small { display: block; font-size: ${isClassic ? ".85em" : "inherit"}; }
    .refund { margin-top: 7px; padding: 5px; border: 1px solid #000; font-weight: 700; }
    footer { margin-top: 9px; text-align: center; }
    footer strong { display: block; margin-top: 5px; font-size: ${
      isClassic ? "12px" : isNarrow ? "10pt" : "11pt"
    }; }
    .footer-note {
      margin-top: 5px;
      ${isClassic ? "font-size: 9.5px;" : ""}
      line-height: 1.4;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(data.seller.legalName)}</h1>
    <div class="address">${address.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}</div>
    ${
      data.seller.gstin
        ? `<div class="gstin">GSTIN: ${escapeHtml(data.seller.gstin)}</div>`
        : ""
    }
    <h2 class="tax-title">${isEstimate ? "PRICE ESTIMATE" : "TAX INVOICE"}</h2>
  </header>
  <div class="separator"></div>
  ${status}
  <section class="meta">
    ${isEstimate ? "" : `<div class="meta-row"><span>Invoice</span><strong>${escapeHtml(data.invoiceNumber)}</strong></div>`}
    <div class="meta-row"><span>Date</span><strong>${escapeHtml(formattedDate)}</strong></div>
    <div class="meta-row"><span>Customer</span><strong>${escapeHtml(customer)}${
      phone ? `<br>${escapeHtml(phone)}` : ""
    }</strong></div>
    ${
      data.placeOfSupplyCode
        ? `<div class="meta-row"><span>Place of supply</span><strong>${escapeHtml(data.placeOfSupplyCode)}</strong></div>`
        : ""
    }
  </section>
  <div class="separator"></div>
  <div class="items-head"><span>Items</span><span>Amount</span></div>
  <div>${itemRows}</div>
  <div class="separator"></div>
  <section class="totals">${totalRows}</section>
  ${refundSection}
  <div class="separator"></div>
  <section>
    <div class="section-title">${data.totals.totalPaise < 0 ? "Refund" : "Payment"}</div>
    <div class="payments">${isEstimate
      ? `<div class="payment-row"><span>${data.totals.totalPaise < 0 ? "No refund issued" : "No payment recorded"}</span></div>`
      : data.amountDuePaise ? paymentRows + moneyRow("Amount due", data.amountDuePaise)
      : paymentRows || '<div class="payment-row"><span>Not recorded</span></div>'}</div>
  </section>
  <footer>
    ${
      isEstimate ? "" : `<div>Points awarded: ${escapeHtml(data.pointsAwarded)}</div>${data.pointsReversed
        ? `<div>Points reversed: ${escapeHtml(data.pointsReversed)}</div>` : ""}`
    }
    <strong>Thank you</strong>
    ${
      data.footerNote
        ? `<div class="footer-note">${escapeHtml(data.footerNote)}</div>`
        : ""
    }
  </footer>
</body>
</html>`
}

export function openThermalPrintWindow(format: ThermalReceiptFormat) {
  return window.open(
    "",
    "_blank",
    `width=${format === 58 ? 340 : 440},height=720`,
  )
}

export function printThermalReceipt(
  data: ThermalReceiptData,
  format: ThermalReceiptFormat,
  popup = openThermalPrintWindow(format),
) {
  if (!popup || popup.closed) return false
  popup.document.open()
  popup.document.write(buildThermalReceiptHtml(data, format))
  popup.document.close()
  const print = () => {
    popup.focus()
    popup.print()
  }
  if (popup.document.readyState === "complete") {
    window.setTimeout(print, 0)
  } else {
    popup.addEventListener("load", print, { once: true })
  }
  return true
}
