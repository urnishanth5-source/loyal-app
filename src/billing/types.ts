import type { StockMovementRules } from "../../supabase/functions/server/stock_movement_rules"

export type GstRateBps = 0 | 500 | 1200 | 1800 | 2800

export type BarcodeLabelSettings = {
  sheetWidthMm: number
  sheetHeightMm: number
  stickersPerSheet: number
  paddingMm: number
  barcodeHeightMm: number
  barcodeModuleWidth: number
  textSizePt: number
  mrpSizePt: number
  showBusinessName: boolean
  businessName: string
  showBarcodeValue: boolean
  showName: boolean
  showPrice: boolean
  showSku: boolean
  showHsn: boolean
  showBrand: boolean
  showSize: boolean
  customText: string
}

export type BillingSettings = {
  businessId: number
  legalName: string
  gstin?: string
  addressLine1: string
  addressLine2?: string
  city: string
  stateName: string
  stateCode: string
  postalCode: string
  invoicePrefix: string
  creditNotePrefix: string
  pointsPerRupee: number
  receiptFooter: string
  stockMovementRules: StockMovementRules
  barcodeLabel: BarcodeLabelSettings
  catalogCustomFields: string[]
  catalogCustomOptions: Record<string, string[]>
  catalogOptions: {
    brands: string[]
    designs: string[]
    sizes: string[]
    categories: string[]
  }
}

export type CatalogItem = {
  id: string
  businessId: number
  itemType: "product" | "service"
  name: string
  category?: string
  brand?: string
  design?: string
  size?: string
  sku?: string
  barcode?: string
  hsnSac: string
  unit: string
  pricePaise: number
  costPricePaise?: number | null
  gstRateBps: GstRateBps
  priceIncludesTax: boolean
  stockQuantity?: number | null
  customValues: Record<string, string>
  discountType: "none" | "percent" | "fixed"
  discountValue: number
  active: boolean
}

export type CartLine = {
  id: string
  lineType?: "purchase" | "return"
  catalogItemId?: string
  itemType: "product" | "service"
  name: string
  hsnSac: string
  unit: string
  quantity: number
  unitPricePaise: number
  gstRateBps: GstRateBps
  priceIncludesTax: boolean
  lineDiscountPaise: number
  automaticDiscountType?: "percent" | "fixed"
  automaticDiscountValue?: number
}

export type CalculatedLine = CartLine & {
  lineNumber: number
  grossBeforeDiscountPaise: number
  allocatedCartDiscountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
}

export type BillingTotals = {
  lines: CalculatedLine[]
  subtotalPaise: number
  purchaseSubtotalPaise: number
  returnSubtotalPaise: number
  lineDiscountPaise: number
  cartDiscountPaise: number
  couponDiscountPaise?: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
}

export type BillingPayment = {
  id: string
  mode: "cash" | "upi" | "card"
  amountPaise: number
  reference?: string
}

export type BillingCustomer = {
  id: string
  name: string
  phone: string
  maskedPhone: string
  points: number
}

export type BillingInvoiceSummary = {
  id: string
  invoiceNumber: string
  status: "paid" | "partially_refunded" | "refunded"
  payLater?: boolean
  payLaterPaidAt?: string | null
  amountDuePaise?: number
  recordedPayments?: Pick<BillingPayment, "mode" | "amountPaise">[]
  customerName?: string
  customerPhone?: string
  totalPaise: number
  purchaseSubtotalPaise: number
  returnSubtotalPaise: number
  transactionType: "sale" | "return"
  pointsAwarded: number
  pointsReversed: number
  createdAt: string
}

export type BillingInvoice = BillingInvoiceSummary & {
  businessId: number
  placeOfSupplyCode: string
  sellerSnapshot: Record<string, string>
  totals: Omit<BillingTotals, "lines">
  lines: CalculatedLine[]
  payments: BillingPayment[]
}
