import {
  ChangeEvent,
  FormEvent,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react"
import { BrowserMultiFormatReader } from "@zxing/browser"
import JsBarcode from "jsbarcode"
import { apiRequest as ownerApiRequest } from "./supabase"
import { rewardCouponAmount, type RewardCoupon } from "../supabase/functions/server/reward_coupon"
import { WorkerAccessSettings } from "./WorkerAccess"
import { InlineLoading, useScreenLoading } from "./loading/PerklynLoading"
import { countryCallingCodes } from "./countryCallingCodes"
import {
  billingPercentageDiscountPaise,
  calculateBillingTotals,
  formatInr,
  rupeesToPaise,
} from "./billing/calculations"
import { downloadInvoicePdf } from "./billing/invoicePdf"
import { billingSettingsWereSaved } from "./billing/settingsSave"
import { payLaterUpdateMessage, verifyPayLaterQuote } from "./billing/payLaterCheckout"
import { createCustomSalesBuckets, salesDateWindow } from "./billing/salesDates"
import { salesPaymentMethods, salesPaymentTotals } from "./billing/salesPaymentTotals"
import { findActiveBarcodeItem } from "./billing/barcodeLookup"
import { catalogStockTotal } from "./billing/catalogStockTotals"
import StockMovementReport, { movementReportLabels } from "./billing/StockMovementReport"
import {
  defaultStockMovementRules,
  normalizeStockMovementRules,
  validStockMovementRules,
  type StockMovementBucket,
} from "../supabase/functions/server/stock_movement_rules"
import {
  buildCatalogRepeatDraft,
  createCatalogRepeatTemplate,
  readCatalogRepeatTemplate,
  writeCatalogRepeatTemplate,
  type CatalogRepeatTemplate,
} from "./billing/catalogRepeat"
import {
  openThermalPrintWindow,
  printThermalReceipt,
  thermalReceiptFormats,
  type ThermalReceiptData,
  type ThermalReceiptFormat,
  type ThermalReceiptSeller,
} from "./billing/receiptPrint"
import type {
  CatalogImportError,
  CatalogImportRow,
} from "./billing/catalogExcel"
import type {
  BarcodeLabelSettings,
  BillingCustomer,
  BillingInvoiceSummary,
  BillingPayment,
  BillingSettings,
  BillingTotals,
  CartLine,
  CatalogItem,
  GstRateBps,
} from "./billing/types"

type Merchant = {
  id: number
  name: string
}
type View = "checkout" | "catalog" | "sales" | "report" | "settings"
type ReportView = "stock" | "sold" | StockMovementBucket
const movementViews = ["fast", "slow", "dead"] as const
const movementRuleFields = [
  ["Fast-moving days", "fastDays", 1, 3650, 1],
  ["Minimum sold for fast-moving (%)", "fastMinimumPercent", 0.01, 100, 0.01],
  ["Slow-moving days", "slowDays", 1, 3650, 1],
  ["Slow-moving range: minimum sold (%)", "slowMinimumPercent", 0, 100, 0.01],
  ["Slow-moving range: maximum sold (%)", "slowMaximumPercent", 0, 100, 0.01],
  ["Dead-stock days", "deadDays", 1, 3650, 1],
] as const
type SoldReportItem = {
  id: string
  catalogItemId?: string
  name: string
  hsnSac: string
  unit: string
  quantity: number
  totalPaise: number
  brand: string
  design: string
  size: string
  category: string
  sku: string
  barcode: string
  customValues: Record<string, string>
}
type PresetSalesRange = "today" | "month" | "3months" | "6months" | "year"
type SalesRange = PresetSalesRange | "custom"

const salesRangeOptions: {
  value: SalesRange
  label: string
}[] = [
  { value: "today", label: "Today" },
  { value: "month", label: "This month" },
  { value: "3months", label: "3 months" },
  { value: "6months", label: "6 months" },
  { value: "year", label: "This year" },
  { value: "custom", label: "Custom dates" },
]

const formatUnits = (value: number) =>
  value.toLocaleString("en-IN", { maximumFractionDigits: 3 })

const salesRangeStart = (range: PresetSalesRange, now: Date) => {
  if (range === "today")
    return new Date(now.getFullYear(), now.getMonth(), now.getDate())
  if (range === "month") return new Date(now.getFullYear(), now.getMonth(), 1)
  if (range === "3months")
    return new Date(now.getFullYear(), now.getMonth() - 2, 1)
  if (range === "6months")
    return new Date(now.getFullYear(), now.getMonth() - 5, 1)
  return new Date(now.getFullYear(), 0, 1)
}

const createSalesBuckets = (range: PresetSalesRange, now: Date) => {
  if (range === "today") {
    return Array.from({ length: 8 }, (_, index) => {
      const hour = index * 3
      return {
        key: `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${index}`,
        label: new Date(2000, 0, 1, hour).toLocaleTimeString("en-IN", {
          hour: "numeric",
        }),
        matches: (date: Date) =>
          date.toDateString() === now.toDateString() &&
          Math.floor(date.getHours() / 3) === index,
        totalPaise: 0,
      }
    })
  }
  if (range === "month") {
    return Array.from({ length: now.getDate() }, (_, index) => {
      const day = index + 1
      return {
        key: `${now.getFullYear()}-${now.getMonth()}-${day}`,
        label: String(day),
        matches: (date: Date) =>
          date.getFullYear() === now.getFullYear() &&
          date.getMonth() === now.getMonth() &&
          date.getDate() === day,
        totalPaise: 0,
      }
    })
  }
  const monthCount =
    range === "3months" ? 3 : range === "6months" ? 6 : now.getMonth() + 1
  return Array.from({ length: monthCount }, (_, index) => {
    const date =
      range === "year"
        ? new Date(now.getFullYear(), index, 1)
        : new Date(
            now.getFullYear(),
            now.getMonth() - monthCount + index + 1,
            1,
          )
    return {
      key: `${date.getFullYear()}-${date.getMonth()}`,
      label: date.toLocaleDateString("en-IN", { month: "short" }),
      matches: (candidate: Date) =>
        candidate.getFullYear() === date.getFullYear() &&
        candidate.getMonth() === date.getMonth(),
      totalPaise: 0,
    }
  })
}

const defaultBarcodeLabelSettings: BarcodeLabelSettings = {
  sheetWidthMm: 100,
  sheetHeightMm: 25,
  stickersPerSheet: 2,
  paddingMm: 1.5,
  barcodeHeightMm: 15,
  barcodeModuleWidth: 1.4,
  textSizePt: 8,
  mrpSizePt: 13,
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
}

const barcodeLabelPriceSize = (mrpSizePt: number) =>
  `min(${mrpSizePt}pt, 15cqw)`

const emptySettings = (businessId: number, name: string): BillingSettings => ({
  businessId,
  legalName: name,
  gstin: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  stateName: "",
  stateCode: "",
  postalCode: "",
  invoicePrefix: "INV",
  creditNotePrefix: "CN",
  pointsPerRupee: 1,
  receiptFooter: "",
  stockMovementRules: { ...defaultStockMovementRules },
  barcodeLabel: { ...defaultBarcodeLabelSettings, businessName: name },
  catalogCustomFields: [],
  catalogCustomOptions: {},
  catalogOptions: {
    brands: [],
    designs: [],
    sizes: [],
    categories: [],
  },
})

const emptyCatalogItem = (businessId: number): CatalogItem => ({
  id: "",
  businessId,
  itemType: "product",
  name: "",
  category: "",
  brand: "",
  design: "",
  size: "",
  sku: "",
  barcode: "",
  hsnSac: "",
  unit: "unit",
  pricePaise: 0,
  costPricePaise: null,
  gstRateBps: 1800,
  priceIncludesTax: true,
  stockQuantity: 0,
  customValues: {},
  discountType: "none",
  discountValue: 0,
  active: true,
})

const normalizeCatalogItem = (
  item: Partial<CatalogItem> & Pick<CatalogItem, "id" | "businessId" | "name">,
): CatalogItem => ({
  id: item.id,
  businessId: item.businessId,
  itemType: item.itemType === "service" ? "service" : "product",
  name: item.name,
  category: item.category ?? "",
  brand: item.brand ?? "",
  design: item.design ?? "",
  size: item.size ?? "",
  sku: item.sku ?? "",
  barcode: item.barcode ?? "",
  hsnSac: item.hsnSac ?? "",
  unit: item.unit ?? "unit",
  pricePaise: Number(item.pricePaise ?? 0),
  costPricePaise:
    item.costPricePaise == null ? null : Number(item.costPricePaise),
  gstRateBps: ([0, 500, 1200, 1800, 2800].includes(Number(item.gstRateBps))
    ? Number(item.gstRateBps)
    : 1800) as GstRateBps,
  priceIncludesTax: item.priceIncludesTax !== false,
  stockQuantity: item.stockQuantity == null ? null : Number(item.stockQuantity),
  customValues:
    item.customValues && typeof item.customValues === "object"
      ? item.customValues
      : {},
  discountType:
    item.discountType === "percent" || item.discountType === "fixed"
      ? item.discountType
      : "none",
  discountValue: Number.isFinite(Number(item.discountValue))
    ? Number(item.discountValue)
    : 0,
  active: item.active !== false,
})

const normalizeBillingSettings = (
  value: BillingSettings,
  fallback: BillingSettings,
): BillingSettings => ({
  ...fallback,
  ...value,
  receiptFooter: value.receiptFooter ?? fallback.receiptFooter ?? "",
  stockMovementRules: normalizeStockMovementRules(value.stockMovementRules ?? fallback.stockMovementRules),
  barcodeLabel: normalizeBarcodeLabelSettings({
    ...fallback.barcodeLabel,
    ...(value.barcodeLabel ?? {}),
  }),
  catalogCustomFields:
    value.catalogCustomFields ?? fallback.catalogCustomFields ?? [],
  catalogCustomOptions:
    value.catalogCustomOptions ?? fallback.catalogCustomOptions ?? {},
  catalogOptions: {
    brands:
      value.catalogOptions?.brands ?? fallback.catalogOptions?.brands ?? [],
    designs:
      value.catalogOptions?.designs ?? fallback.catalogOptions?.designs ?? [],
    sizes: value.catalogOptions?.sizes ?? fallback.catalogOptions?.sizes ?? [],
    categories:
      value.catalogOptions?.categories ??
      fallback.catalogOptions?.categories ??
      [],
  },
})

const clampBarcodeSetting = (value: number, minimum: number, maximum: number) =>
  Math.min(maximum, Math.max(minimum, Number(value) || minimum))

const normalizeBarcodeLabelSettings = (
  value: BarcodeLabelSettings,
): BarcodeLabelSettings => {
  const sheetWidthMm = clampBarcodeSetting(value.sheetWidthMm, 30, 300)
  const sheetHeightMm = clampBarcodeSetting(value.sheetHeightMm, 15, 100)
  const stickersPerSheet = Math.round(
    clampBarcodeSetting(value.stickersPerSheet, 1, 6),
  )
  const stickerWidthMm = sheetWidthMm / stickersPerSheet
  return {
    ...value,
    sheetWidthMm,
    sheetHeightMm,
    stickersPerSheet,
    paddingMm: clampBarcodeSetting(
      value.paddingMm,
      0,
      Math.min(10, stickerWidthMm / 4),
    ),
    barcodeHeightMm: clampBarcodeSetting(
      value.barcodeHeightMm,
      6,
      Math.max(6, sheetHeightMm - 4),
    ),
    barcodeModuleWidth: clampBarcodeSetting(value.barcodeModuleWidth, 0.8, 3),
    textSizePt: clampBarcodeSetting(value.textSizePt, 6, 16),
    mrpSizePt: clampBarcodeSetting(value.mrpSizePt || defaultBarcodeLabelSettings.mrpSizePt, 6, 24),
    businessName: String(value.businessName ?? "")
      .trim()
      .slice(0, 80),
    customText: String(value.customText ?? "")
      .trim()
      .slice(0, 80),
  }
}

const receiptSellerFromSettings = (
  settings: BillingSettings,
): ThermalReceiptSeller => ({
  legalName: settings.legalName,
  gstin: settings.gstin,
  addressLine1: settings.addressLine1,
  addressLine2: settings.addressLine2,
  city: settings.city,
  stateName: settings.stateName,
  postalCode: settings.postalCode,
})

const historicalInvoiceTotals = (sale: any): BillingTotals => ({
  lines: sale.items.map((item: any, index: number) => ({
    id: item.id,
    lineNumber: index + 1,
    catalogItemId: item.catalog_item_id,
    lineType: item.line_type === "return" ? "return" : "purchase",
    itemType: item.item_type,
    name: item.name,
    hsnSac: item.hsn_sac,
    unit: item.unit,
    quantity: Number(item.quantity),
    unitPricePaise: Number(item.unit_price_paise),
    priceIncludesTax: item.price_includes_tax,
    gstRateBps: Number(item.gst_rate_bps) as GstRateBps,
    lineDiscountPaise: Number(item.line_discount_paise),
    grossBeforeDiscountPaise: Number(item.gross_before_discount_paise),
    allocatedCartDiscountPaise: Number(item.allocated_cart_discount_paise),
    taxablePaise: Number(item.taxable_paise),
    cgstPaise: Number(item.cgst_paise),
    sgstPaise: Number(item.sgst_paise),
    igstPaise: Number(item.igst_paise),
    totalPaise: Number(item.total_paise),
  })),
  subtotalPaise: Number(sale.invoice.subtotal_paise),
  purchaseSubtotalPaise: Number(
    sale.invoice.purchase_subtotal_paise ?? sale.invoice.subtotal_paise,
  ),
  returnSubtotalPaise: Number(sale.invoice.return_subtotal_paise ?? 0),
  lineDiscountPaise: Number(sale.invoice.line_discount_paise),
  cartDiscountPaise: Number(sale.invoice.cart_discount_paise),
  couponDiscountPaise: Number(sale.invoice.coupon_discount_paise ?? 0),
  taxablePaise: Number(sale.invoice.taxable_paise),
  cgstPaise: Number(sale.invoice.cgst_paise),
  sgstPaise: Number(sale.invoice.sgst_paise),
  igstPaise: Number(sale.invoice.igst_paise),
  totalPaise: Number(sale.invoice.total_paise),
})

const historicalInvoicePayments = (sale: any): BillingPayment[] =>
  sale.payments.map((payment: any) => ({
    id: payment.id,
    mode: payment.payment_mode,
    amountPaise: Number(payment.amount_paise),
    reference: payment.reference,
  }))

const invoiceItemToCartLine = (item: any): CartLine => ({
  id: item.id,
  catalogItemId: item.catalog_item_id ?? undefined,
  lineType: item.line_type === "return" ? "return" : "purchase",
  itemType: item.item_type === "service" ? "service" : "product",
  name: item.name,
  hsnSac: item.hsn_sac,
  unit: item.unit,
  quantity: Number(item.quantity),
  unitPricePaise: Number(item.unit_price_paise),
  priceIncludesTax: item.price_includes_tax !== false,
  gstRateBps: Number(item.gst_rate_bps) as GstRateBps,
  lineDiscountPaise: Number(item.line_discount_paise),
})

const automaticDiscountPaise = (
  item: Pick<CartLine, "unitPricePaise" | "automaticDiscountType" | "automaticDiscountValue">,
  quantity: number,
) => {
  const gross = Math.max(0, Math.round(item.unitPricePaise * quantity))
  if (item.automaticDiscountType === "percent")
    return Math.min(
      gross,
      Math.round((gross * Number(item.automaticDiscountValue ?? 0)) / 100),
    )
  if (item.automaticDiscountType === "fixed")
    return Math.min(
      gross,
      Math.round(Number(item.automaticDiscountValue ?? 0) * quantity),
    )
  return 0
}

const toCartLine = (
  item: CatalogItem,
  lineType: CartLine["lineType"] = "purchase",
): CartLine => {
  const line: CartLine = {
    id: crypto.randomUUID(),
    lineType,
    catalogItemId: item.id,
    itemType: item.itemType,
    name: item.name,
    hsnSac: item.hsnSac,
    unit: item.unit,
    quantity: 1,
    unitPricePaise: item.pricePaise,
    gstRateBps: item.gstRateBps,
    priceIncludesTax: item.priceIncludesTax,
    lineDiscountPaise: 0,
    automaticDiscountType:
      lineType === "return" || item.discountType === "none"
        ? undefined
        : item.discountType,
    automaticDiscountValue:
      lineType === "return" ? undefined : item.discountValue,
  }
  line.lineDiscountPaise =
    lineType === "return" ? 0 : automaticDiscountPaise(line, line.quantity)
  return line
}

const ean13CheckDigit = (value: string) => {
  const sum = value
    .split("")
    .reduce(
      (total, digit, index) =>
        total + Number(digit) * (index % 2 === 0 ? 1 : 3),
      0,
    )
  return String((10 - (sum % 10)) % 10)
}

const generateEan13 = (businessId: number) => {
  const seed =
    `${String(businessId).slice(-4).padStart(4, "0")}${Date.now().toString().slice(-8)}`.slice(
      0,
      12,
    )
  return `${seed}${ean13CheckDigit(seed)}`
}

function BarcodeGraphic({ value }: { value: string }) {
  const ref = useRef<SVGSVGElement>(null)
  useEffect(() => {
    if (!ref.current || !value) return
    try {
      JsBarcode(ref.current, value, {
        format: "CODE128",
        displayValue: true,
        background: "transparent",
        lineColor: "#2b0d4f",
        height: 54,
        margin: 4,
      })
    } catch {
      ref.current.replaceChildren()
    }
  }, [value])
  return <svg ref={ref} className="billing-barcode-preview" />
}

function SalesLineChart({
  buckets,
}: {
  buckets: {
    key: string
    label: string
    totalPaise: number
  }[]
}) {
  const width = 800
  const height = 260
  const left = 64
  const right = 20
  const top = 24
  const bottom = 45
  const chartWidth = width - left - right
  const chartHeight = height - top - bottom
  const maxValue = Math.max(...buckets.map((bucket) => bucket.totalPaise), 1)
  const points = buckets.map((bucket, index) => ({
    ...bucket,
    x:
      buckets.length === 1
        ? left + chartWidth / 2
        : left + (index / (buckets.length - 1)) * chartWidth,
    y: top + chartHeight - (bucket.totalPaise / maxValue) * chartHeight,
  }))
  const linePoints = points.map((point) => `${point.x},${point.y}`).join(" ")
  const areaPoints = `${left},${top + chartHeight} ${linePoints} ${
    left + chartWidth
  },${top + chartHeight}`
  const labelInterval = Math.max(1, Math.ceil(buckets.length / 8))

  return (
    <div className="billing-sales-chart">
      <div className="billing-sales-chart-head">
        <span>Sales trend</span>
        <small>Hover a point to see its total</small>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Line chart showing sales totals over the selected period"
      >
        {[0, 0.5, 1].map((ratio) => {
          const y = top + chartHeight * ratio
          const value = Math.round(maxValue * (1 - ratio))
          return (
            <g key={ratio}>
              <line
                className="billing-chart-grid"
                x1={left}
                x2={left + chartWidth}
                y1={y}
                y2={y}
              />
              <text className="billing-chart-axis" x={left - 10} y={y + 4}>
                {formatInr(value)}
              </text>
            </g>
          )
        })}
        <polygon className="billing-chart-area" points={areaPoints} />
        <polyline className="billing-chart-line" points={linePoints} />
        {points.map((point, index) => (
          <g key={point.key}>
            <circle
              className="billing-chart-point"
              cx={point.x}
              cy={point.y}
              r="5"
            >
              <title>
                {point.label}: {formatInr(point.totalPaise)}
              </title>
            </circle>
            {(index % labelInterval === 0 || index === points.length - 1) && (
              <text className="billing-chart-label" x={point.x} y={height - 16}>
                {point.label}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  )
}

function WorkspaceButton({
  children,
  onClick,
  type = "button",
  secondary = false,
  disabled = false,
  active,
}: {
  children: React.ReactNode
  onClick?: () => void
  type?: "button" | "submit"
  secondary?: boolean
  disabled?: boolean
  active?: boolean
}) {
  return (
    <button
      type={type}
      className={`btn ${secondary ? "btn-secondary" : "btn-primary"} ${
        active ? "billing-range-active" : ""
      }`}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
    >
      {children}
    </button>
  )
}

export default function BillingWorkspace({
  merchant,
  onClose,
  onDataChanged,
  requestApi: apiRequest = ownerApiRequest,
  worker = false,
}: {
  merchant: Merchant
  onClose: () => void
  onDataChanged: () => void
  requestApi?: typeof ownerApiRequest
  worker?: boolean
}) {
  const trackRequest = async (action: string, invoiceId?: string) => {
    if (!worker) return
    await apiRequest("/worker/billing-event", {
      method: "POST",
      body: JSON.stringify({ businessId: merchant.id, action, invoiceId }),
    })
  }
  const trackPrint = (action: string, invoiceId?: string) => {
    void trackRequest(action, invoiceId).catch((error) => setMessage(error.message))
  }
  const [view, setView] = useState<View>("checkout")
  const [reportView, setReportView] = useState<ReportView>("stock")
  const [settings, setSettings] = useState<BillingSettings | null>(null)
  const [loadedSettingsBusinessId, setLoadedSettingsBusinessId] = useState<number | null>(null)
  const settingsReady = loadedSettingsBusinessId === merchant.id
  const [settingsDraft, setSettingsDraft] = useState(() =>
    emptySettings(merchant.id, merchant.name),
  )
  const barcodeLabelPreview = normalizeBarcodeLabelSettings(
    settingsDraft.barcodeLabel,
  )
  const [catalog, setCatalog] = useState<CatalogItem[]>([])
  const catalogImportInput = useRef<HTMLInputElement>(null)
  const catalogEditInput = useRef<HTMLInputElement>(null)
  const [catalogImportMode, setCatalogImportMode] = useState<"create" | "edit">(
    "create",
  )
  const [catalogImportRows, setCatalogImportRows] =
    useState<CatalogImportRow[]>([])
  const [catalogImportErrors, setCatalogImportErrors] =
    useState<CatalogImportError[]>([])
  const [catalogImportFileName, setCatalogImportFileName] = useState("")
  const [catalogImportProgress, setCatalogImportProgress] = useState("")
  const [catalogExporting, setCatalogExporting] = useState(false)
  const [showDeleteCatalog, setShowDeleteCatalog] = useState(false)
  const [catalogDeletePin, setCatalogDeletePin] = useState("")
  const [catalogDeleting, setCatalogDeleting] = useState(false)
  const [catalogDraft, setCatalogDraft] = useState(() =>
    emptyCatalogItem(merchant.id),
  )
  const [catalogEditorOpen, setShowCatalogEditor] = useState(false)
  const showCatalogEditor = catalogEditorOpen && catalogDraft.businessId === merchant.id
  const [catalogRepeatTemplates, setCatalogRepeatTemplates] = useState<Record<number, CatalogRepeatTemplate | null>>({})
  const catalogRepeatTemplate = catalogRepeatTemplates[merchant.id]
  const [catalogRepeatMode, setCatalogRepeatMode] = useState<{ businessId: number; clearedOptions: boolean } | null>(null)
  const repeatingCatalogItem = catalogRepeatMode?.businessId === merchant.id ? catalogRepeatMode : null
  const catalogBarcodeInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const template = readCatalogRepeatTemplate(merchant.id)
    setCatalogRepeatTemplates((current) => current[merchant.id] !== undefined
      ? current
      : { ...current, [merchant.id]: template })
  }, [merchant.id])
  useEffect(() => {
    if (view === "catalog" && showCatalogEditor && repeatingCatalogItem) {
      catalogBarcodeInput.current?.focus()
    }
  }, [view, showCatalogEditor, repeatingCatalogItem])
  const [catalogQuery, setCatalogQuery] = useState("")
  const [catalogListQuery, setCatalogListQuery] = useState("")
  const [catalogFilters, setCatalogFilters] = useState({
    brand: "",
    design: "",
    size: "",
    category: "",
    stock: "",
    custom: {} as Record<string, string>,
  })
  const [stockReportQuery, setStockReportQuery] = useState("")
  const [stockReportFilters, setStockReportFilters] = useState({
    brand: "",
    design: "",
    size: "",
    category: "",
    stock: "",
    custom: {} as Record<string, string>,
  })
  const [soldReportItems, setSoldReportItems] = useState<SoldReportItem[]>([])
  const [soldReportQuery, setSoldReportQuery] = useState("")
  const [soldReportFrom, setSoldReportFrom] = useState("")
  const [soldReportTo, setSoldReportTo] = useState("")
  const [appliedSoldReportFrom, setAppliedSoldReportFrom] = useState("")
  const [appliedSoldReportTo, setAppliedSoldReportTo] = useState("")
  const [soldReportFilters, setSoldReportFilters] = useState({
    brand: "",
    design: "",
    size: "",
    category: "",
    custom: {} as Record<string, string>,
  })
  const [customName, setCustomName] = useState("")
  const [customHsn, setCustomHsn] = useState("")
  const [customPrice, setCustomPrice] = useState("")
  const [customGstRate, setCustomGstRate] = useState<GstRateBps>(1800)
  const [barcodeScan, setBarcodeScan] = useState("")
  const [showBarcodeScanner, setShowBarcodeScanner] = useState(false)
  const scannerVideo = useRef<HTMLVideoElement>(null)
  const hardwareScanBuffer = useRef("")
  const hardwareScanAt = useRef(0)
  const [newCustomField, setNewCustomField] = useState("")
  const [newCustomCatalogOption, setNewCustomCatalogOption] =
    useState<Record<string, string>>({})
  const [newCatalogOption, setNewCatalogOption] =
    useState<Record<string, string>>({})
  const [cart, setCart] = useState<CartLine[]>([])
  const [returnMode, setReturnMode] = useState(false)
  const [cartDiscount, setCartDiscount] = useState("")
  const [cartDiscountPercent, setCartDiscountPercent] = useState("")
  const [placeOfSupply, setPlaceOfSupply] = useState("")
  const [customerQuery, setCustomerQuery] = useState("")
  const [customers, setCustomers] = useState<BillingCustomer[]>([])
  const [customer, setCustomer] = useState<BillingCustomer | null>(null)
  const [customerSelectionSource, setCustomerSelectionSource] =
    useState<"added" | "selected" | null>(null)
  const [showAddCustomer, setShowAddCustomer] = useState(false)
  const [newCustomerName, setNewCustomerName] = useState("")
  const [newCustomerCountry, setNewCustomerCountry] = useState("India")
  const [newCustomerLocalPhone, setNewCustomerLocalPhone] = useState("")
  const [payments, setPayments] = useState<BillingPayment[]>([
    { id: crypto.randomUUID(), mode: "cash", amountPaise: 0 },
  ])
  const [deferredRowId, setDeferredRowId] = useState<string | null>(null)
  const [completedPayments, setCompletedPayments] = useState<BillingPayment[]>([])
  const finalizeAttempt = useRef<{ snapshot: string; key: string } | null>(null)
  const [salesView, setSalesView] = useState<"overview" | "payments" | "payLater">("overview")
  const showPayLater = salesView === "payLater"
  const [outstandingBills, setOutstandingBills] = useState<BillingInvoiceSummary[] | null>(null)
  const [outstandingError, setOutstandingError] = useState("")
  const [outstandingRefresh, setOutstandingRefresh] = useState(0)
  const [settlementMode, setSettlementMode] = useState<BillingPayment["mode"]>("cash")
  const [settlementError, setSettlementError] = useState("")
  const [salesRange, setSalesRange] = useState<SalesRange>("month")
  const [salesFrom, setSalesFrom] = useState("")
  const [salesThrough, setSalesThrough] = useState("")
  const [customWindow, setCustomWindow] = useState<ReturnType<typeof salesDateWindow>>(null)
  const [dateError, setDateError] = useState("")
  const [periodSales, setPeriodSales] = useState<{ invoices: BillingInvoiceSummary[]; includesPayments?: boolean; error?: string } | null>(null)
  const [salesRefresh, setSalesRefresh] = useState(0)
  const [selectedSale, setSelectedSale] = useState<any>(null)
  const [editingInvoice, setEditingInvoice] = useState(false)
  const [invoiceEditLines, setInvoiceEditLines] = useState<CartLine[]>([])
  const [invoiceEditDiscount, setInvoiceEditDiscount] = useState("")
  const [invoiceDiscountMode, setInvoiceDiscountMode] = useState<"amount" | "percent">("amount")
  const [invoiceCatalogItem, setInvoiceCatalogItem] = useState("")
  const [invoiceEditError, setInvoiceEditError] = useState("")
  const [invoiceBarcode, setInvoiceBarcode] = useState("")
  const [invoiceBarcodeStatus, setInvoiceBarcodeStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [invoiceCameraOpen, setInvoiceCameraOpen] = useState(false)
  const invoiceBarcodeField = useRef<HTMLInputElement>(null)
  const invoiceCameraVideo = useRef<HTMLVideoElement>(null)
  const invoiceHeading = useRef<HTMLElement>(null)
  const invoiceOpener = useRef<HTMLElement | null>(null)
  const activeInvoiceId = selectedSale?.invoice?.id
  useEffect(() => {
    if (activeInvoiceId) {
      if (editingInvoice) invoiceBarcodeField.current?.focus()
      else invoiceHeading.current?.focus()
    }
    else if (invoiceOpener.current) {
      invoiceOpener.current.focus()
      invoiceOpener.current = null
    }
  }, [activeInvoiceId, editingInvoice])
  const [lastInvoice, setLastInvoice] = useState<BillingInvoiceSummary | null>(
    null,
  )
  const [completedTotals, setCompletedTotals] = useState<BillingTotals | null>(null)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [rewardCode, setRewardCode] = useState("")
  const [rewardCodeMessage, setRewardCodeMessage] = useState("")
  const [appliedCoupon, setAppliedCoupon] = useState<{ code: string; coupon: RewardCoupon; customerId: string; businessId: number } | null>(null)
  const percentageDiscountPaise = useMemo(() => {
    const netBeforeCartDiscount = cart.reduce((sum, line) => {
      if (line.lineType === "return") return sum
      const gross = Math.max(0, Math.round(line.unitPricePaise * line.quantity))
      return sum + Math.max(0, gross - line.lineDiscountPaise)
    }, 0)
    const percentage = Math.min(
      100,
      Math.max(0, Number(cartDiscountPercent) || 0),
    )
    return Math.round((netBeforeCartDiscount * percentage) / 100)
  }, [cart, cartDiscountPercent])
  const combinedCartDiscountPaise =
    rupeesToPaise(cartDiscount) + percentageDiscountPaise
  const hasReturn = cart.some((line) => line.lineType === "return")
  const activeCoupon = !hasReturn && appliedCoupon?.customerId === customer?.id &&
    appliedCoupon?.businessId === merchant.id ? appliedCoupon : null
  const manualTotals = useMemo(
    () =>
      calculateBillingTotals(
        cart,
        combinedCartDiscountPaise,
        settings?.stateCode ?? "",
        placeOfSupply || settings?.stateCode || "",
      ),
    [cart, combinedCartDiscountPaise, settings, placeOfSupply],
  )
  const couponDiscountPaise = activeCoupon ? rewardCouponAmount(
    activeCoupon.coupon, manualTotals.purchaseSubtotalPaise - manualTotals.lineDiscountPaise, manualTotals.cartDiscountPaise,
  ) : 0
  const totals = useMemo(() => couponDiscountPaise > 0 ? {
    ...calculateBillingTotals(cart, combinedCartDiscountPaise + couponDiscountPaise,
      settings?.stateCode ?? "", placeOfSupply || settings?.stateCode || ""),
    couponDiscountPaise,
  } : manualTotals, [cart, combinedCartDiscountPaise, couponDiscountPaise, settings, placeOfSupply, manualTotals])
  const editDiscountPaise = invoiceDiscountMode === "percent"
    ? billingPercentageDiscountPaise(invoiceEditLines, Number(invoiceEditDiscount))
    : rupeesToPaise(invoiceEditDiscount)
  const invoiceEditTotals = useMemo(() => {
    const invoice = selectedSale?.invoice
    if (!invoice) return calculateBillingTotals([], 0, "", "")
    return calculateBillingTotals(
      invoiceEditLines,
      editDiscountPaise,
      String(invoice.seller_snapshot?.stateCode ?? ""),
      String(invoice.place_of_supply_code ?? ""),
    )
  }, [editDiscountPaise, invoiceEditLines, selectedSale])
  const projectedPoints =
    customer && settings
      ? Math.floor(
          (Math.max(0, totals.totalPaise) * settings.pointsPerRupee) / 100,
        )
      : 0
  const payLater = deferredRowId !== null
  const upfrontPayments = payLater
    ? payments.filter((payment) => payment.id !== deferredRowId && payment.amountPaise > 0)
    : payments
  const paymentTotal = upfrontPayments.reduce(
    (sum, payment) => sum + payment.amountPaise,
    0,
  )
  const canPayLater = totals.totalPaise > 0 && !cart.some((line) => line.lineType === "return")
  const remainingPaise = totals.totalPaise - paymentTotal
  const outstandingAmount = (invoice: BillingInvoiceSummary) =>
    invoice.payLater && !invoice.payLaterPaidAt ? invoice.amountDuePaise ?? invoice.totalPaise : 0
  const historicalOutstanding = (invoice: { pay_later?: boolean; pay_later_paid_at?: string; pay_later_amount_paise?: number; total_paise: number }) =>
    invoice.pay_later && !invoice.pay_later_paid_at ? Number(invoice.pay_later_amount_paise ?? invoice.total_paise) : 0
  const filteredCatalog = useMemo(
    () =>
      catalog.filter((item) => {
        const query = catalogListQuery.trim().toLowerCase()
        if (
          query &&
          !`${item.name} ${item.brand} ${item.design} ${item.size} ${item.category} ${item.sku} ${item.barcode} ${item.hsnSac}`
            .toLowerCase()
            .includes(query)
        )
          return false
        if (catalogFilters.brand && item.brand !== catalogFilters.brand)
          return false
        if (catalogFilters.design && item.design !== catalogFilters.design)
          return false
        if (catalogFilters.size && item.size !== catalogFilters.size)
          return false
        if (
          catalogFilters.category &&
          item.category !== catalogFilters.category
        )
          return false
        if (
          catalogFilters.stock === "in" &&
          !(item.stockQuantity != null && item.stockQuantity > 0)
        )
          return false
        if (
          catalogFilters.stock === "out" &&
          !(item.stockQuantity != null && item.stockQuantity <= 0)
        )
          return false
        if (catalogFilters.stock === "untracked" && item.stockQuantity != null)
          return false
        return Object.entries(catalogFilters.custom).every(
          ([field, value]) => !value || item.customValues?.[field] === value,
        )
      }),
    [catalog, catalogFilters, catalogListQuery],
  )
  const filteredStockTotal = useMemo(
    () =>
      new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(
        catalogStockTotal(filteredCatalog),
      ),
    [filteredCatalog],
  )
  const hasCatalogFilters = Boolean(
    catalogListQuery.trim() ||
      catalogFilters.brand ||
      catalogFilters.design ||
      catalogFilters.size ||
      catalogFilters.category ||
      catalogFilters.stock ||
      Object.values(catalogFilters.custom).some(Boolean),
  )
  const stockReportItems = useMemo(
    () =>
      catalog.filter((item) => {
        if (item.itemType !== "product") return false
        const query = stockReportQuery.trim().toLowerCase()
        if (
          query &&
          !`${item.name} ${item.brand} ${item.design} ${item.size} ${item.category} ${item.sku} ${item.barcode} ${item.hsnSac}`
            .toLowerCase()
            .includes(query)
        )
          return false
        if (stockReportFilters.brand && item.brand !== stockReportFilters.brand)
          return false
        if (
          stockReportFilters.design &&
          item.design !== stockReportFilters.design
        )
          return false
        if (stockReportFilters.size && item.size !== stockReportFilters.size)
          return false
        if (
          stockReportFilters.category &&
          item.category !== stockReportFilters.category
        )
          return false
        if (
          stockReportFilters.stock === "in" &&
          !(item.stockQuantity != null && item.stockQuantity > 0)
        )
          return false
        if (
          stockReportFilters.stock === "out" &&
          !(item.stockQuantity != null && item.stockQuantity <= 0)
        )
          return false
        if (
          stockReportFilters.stock === "untracked" &&
          item.stockQuantity != null
        )
          return false
        return Object.entries(stockReportFilters.custom).every(
          ([field, value]) => !value || item.customValues?.[field] === value,
        )
      }),
    [catalog, stockReportFilters, stockReportQuery],
  )
  const filteredSoldReportItems = useMemo(
    () =>
      soldReportItems.filter((item) => {
        const query = soldReportQuery.trim().toLowerCase()
        if (
          query &&
          !`${item.name} ${item.brand} ${item.design} ${item.size} ${item.category} ${item.sku} ${item.barcode} ${item.hsnSac}`
            .toLowerCase()
            .includes(query)
        )
          return false
        if (soldReportFilters.brand && item.brand !== soldReportFilters.brand)
          return false
        if (
          soldReportFilters.design &&
          item.design !== soldReportFilters.design
        )
          return false
        if (soldReportFilters.size && item.size !== soldReportFilters.size)
          return false
        if (
          soldReportFilters.category &&
          item.category !== soldReportFilters.category
        )
          return false
        return Object.entries(soldReportFilters.custom).every(
          ([field, value]) => !value || item.customValues?.[field] === value,
        )
      }),
    [soldReportFilters, soldReportItems, soldReportQuery],
  )
  const stockReportTotals = useMemo(
    () => ({
      all: catalog
        .filter((item) => item.itemType === "product")
        .reduce((total, item) => total + Number(item.stockQuantity ?? 0), 0),
      filtered: stockReportItems.reduce(
        (total, item) => total + Number(item.stockQuantity ?? 0),
        0,
      ),
    }),
    [catalog, stockReportItems],
  )
  const soldReportTotals = useMemo(
    () => ({
      all: soldReportItems.reduce(
        (total, item) => total + Number(item.quantity),
        0,
      ),
      filtered: filteredSoldReportItems.reduce(
        (total, item) => total + Number(item.quantity),
        0,
      ),
    }),
    [filteredSoldReportItems, soldReportItems],
  )
  const salesReport = useMemo(() => {
    const now = new Date()
    const periodInvoices = periodSales?.invoices ?? []
    const rangeInvoices = periodInvoices.filter((invoice) => invoice.transactionType === "sale")
    const rangeReturns = periodInvoices.filter((invoice) => invoice.transactionType === "return")
    const buckets = salesRange === "custom"
      ? customWindow ? createCustomSalesBuckets(customWindow) : []
      : createSalesBuckets(salesRange, now)
    rangeInvoices.forEach((invoice) => {
      const createdAt = new Date(invoice.createdAt)
      const bucket = buckets.find((item) => item.matches(createdAt))
      if (bucket) bucket.totalPaise += invoice.totalPaise
    })
    const totalPaise = rangeInvoices.reduce(
      (sum, invoice) => sum + invoice.totalPaise,
      0,
    )
    return {
      invoices: rangeInvoices,
      returns: rangeReturns,
      returnPaise: rangeReturns.reduce(
        (sum, invoice) => sum + Math.abs(invoice.totalPaise),
        0,
      ),
      buckets,
      paymentTotals: salesPaymentTotals(rangeInvoices),
      totalPaise,
      averagePaise:
        rangeInvoices.length > 0
          ? Math.round(totalPaise / rangeInvoices.length)
          : 0,
    }
  }, [periodSales, salesRange, customWindow])

  useEffect(() => {
    if (view !== "sales" || showPayLater || (salesRange === "custom" && !customWindow)) return
    const controller = new AbortController()
    const now = new Date()
    const window = salesRange === "custom" ? customWindow! : { start: salesRangeStart(salesRange, now), end: now }
    const load = async () => {
      setPeriodSales(null)
      try {
        const rows: BillingInvoiceSummary[] = []
        const params = new URLSearchParams({ businessId: String(merchant.id), from: window.start.toISOString(), to: window.end.toISOString(), includePayments: "true" })
        let offset: number | null = 0
        let includesPayments = true
        while (offset !== null && !controller.signal.aborted) {
          params.set("offset", String(offset))
          const page: { invoices: BillingInvoiceSummary[]; nextOffset?: number | null; includesPayments?: boolean } = await apiRequest(`/billing/invoices?${params}`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]),
          })
          if (page.nextOffset === undefined)
            throw new Error("Sales date ranges require the latest Perklyn server.")
          includesPayments = includesPayments && page.includesPayments === true
          rows.push(...page.invoices)
          offset = page.nextOffset
        }
        if (!controller.signal.aborted) setPeriodSales({ invoices: rows, includesPayments })
      } catch (error) {
        if (!controller.signal.aborted) setPeriodSales({ invoices: [], error: error instanceof Error ? error.message : "Unable to load sales for these dates." })
      }
    }
    void load()
    return () => controller.abort()
  }, [apiRequest, merchant.id, view, showPayLater, salesRange, customWindow, salesRefresh])

  useEffect(() => {
    if (view !== "sales" || !showPayLater) return
    const controller = new AbortController()
    setOutstandingBills(null)
    setOutstandingError("")
    const load = async () => {
      try {
        const rows: BillingInvoiceSummary[] = []
        let offset: number | null = 0
        while (offset !== null && !controller.signal.aborted) {
          const page: { invoices: BillingInvoiceSummary[]; nextOffset?: number | null } = await apiRequest(
            `/billing/invoices?businessId=${merchant.id}&payLater=outstanding&offset=${offset}`,
            { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]) },
          )
          if (page.nextOffset === undefined) throw new Error("Pay Later requires the latest Perklyn server.")
          rows.push(...page.invoices)
          offset = page.nextOffset
        }
        if (!controller.signal.aborted) setOutstandingBills(rows)
      } catch (error) {
        if (!controller.signal.aborted) setOutstandingError(error instanceof Error ? error.message : "Unable to load Pay Later bills.")
      }
    }
    void load()
    return () => controller.abort()
  }, [view, showPayLater, merchant.id, apiRequest, outstandingRefresh])

  const fetchAllCatalogItems = async (signal?: AbortSignal) => {
    const items: CatalogItem[] = []
    const pageSize = 1000
    for (let offset = 0; ; offset += pageSize) {
      const result = await apiRequest<{ items: CatalogItem[] }>(
        `/billing/catalog?businessId=${merchant.id}&status=all&offset=${offset}&limit=${pageSize}`,
        { signal },
      )
      items.push(...result.items.map((item) => normalizeCatalogItem(item)))
      if (result.items.length < pageSize) break
    }
    return items
  }
  const loadCatalog = async () => {
    const items = await fetchAllCatalogItems()
    setCatalog(items)
  }
  const refreshSales = () => {
    setPeriodSales(null)
    setSalesRefresh((value) => value + 1)
  }
  const loadSoldReport = async (
    from = appliedSoldReportFrom,
    to = appliedSoldReportTo,
  ) => {
    const params = new URLSearchParams({ businessId: String(merchant.id) })
    if (from) {
      params.set("from", new Date(`${from}T00:00:00`).toISOString())
    }
    if (to) {
      const exclusiveEnd = new Date(`${to}T00:00:00`)
      exclusiveEnd.setDate(exclusiveEnd.getDate() + 1)
      params.set("to", exclusiveEnd.toISOString())
    }
    const result = await apiRequest<{ items: SoldReportItem[] }>(
      `/billing/reports/sold?${params.toString()}`,
    )
    setSoldReportItems(result.items)
    setAppliedSoldReportFrom(from)
    setAppliedSoldReportTo(to)
  }
  const applySoldReportPeriod = () => {
    if (soldReportFrom && soldReportTo && soldReportFrom > soldReportTo) {
      setMessage("The sold report From date must be before the To date.")
      return
    }
    setMessage("")
    loadSoldReport(soldReportFrom, soldReportTo).catch((error) =>
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to load the sold items report.",
      ),
    )
  }
  const [initialBilling, setInitialBilling] = useState(true)
  const [initialBillingError, setInitialBillingError] = useState("")
  const [billingRetry, setBillingRetry] = useState(0)
  useScreenLoading(initialBilling, "Opening Billing / POS", 175, !initialBillingError)
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])
    setInitialBilling(true)
    setInitialBillingError("")
    Promise.all([
      apiRequest<{ settings: BillingSettings | null }>(`/billing/settings?businessId=${merchant.id}`, { signal }),
      fetchAllCatalogItems(signal),
    ])
      .then(([result, items]) => {
        if (controller.signal.aborted) return
        const defaults = emptySettings(merchant.id, merchant.name)
        const loadedSettings = result.settings
          ? normalizeBillingSettings(result.settings, defaults)
          : null
        setSettings(loadedSettings)
        setSettingsDraft(loadedSettings ?? defaults)
        if (loadedSettings) setPlaceOfSupply(loadedSettings.stateCode)
        setLoadedSettingsBusinessId(merchant.id)
        setCatalog(items)
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setInitialBillingError(error instanceof Error ? error.message : "Unable to load billing data.")
      })
      .finally(() => { if (!controller.signal.aborted) setInitialBilling(false) })
    return () => controller.abort()
  }, [merchant.id, billingRetry])
  useEffect(() => {
    if (view !== "report" || reportView !== "sold") return
    loadSoldReport().catch((error) =>
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to load the sold items report.",
      ),
    )
  }, [merchant.id, reportView, view])

  const updateLine = (id: string, patch: Partial<CartLine>) =>
    setCart((items) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    )

  const updateBarcodeLabel = (patch: Partial<BarcodeLabelSettings>) =>
    setSettingsDraft((current) => ({
      ...current,
      barcodeLabel: { ...current.barcodeLabel, ...patch },
    }))

  const searchCustomers = async () => {
    setBusy(true)
    setMessage("")
    try {
      const result = await apiRequest<{ customers: BillingCustomer[] }>(
        `/billing/customers?businessId=${merchant.id}&query=${encodeURIComponent(customerQuery)}`,
        { headers: { "X-Worker-Activity": "explicit" } },
      )
      setCustomers(result.customers)
      if (result.customers.length === 0)
        setMessage("No matching loyalty customer was found.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to search customers.",
      )
    } finally {
      setBusy(false)
    }
  }

  const addCheckoutCustomer = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage("")
    try {
      const country =
        countryCallingCodes.find(
          (option) => option.country === newCustomerCountry,
        ) ?? countryCallingCodes[0]
      const internationalPhone =
        `${country.dial} ${newCustomerLocalPhone}`.trim()
      const result = await apiRequest<{ customer: BillingCustomer }>(
        "/billing/customers",
        {
          method: "POST",
          body: JSON.stringify({
            businessId: merchant.id,
            name: newCustomerName,
            phone: internationalPhone,
          }),
        },
      )
      setCustomer(result.customer)
      setCustomerSelectionSource("added")
      setCustomers([])
      setCustomerQuery("")
      setShowAddCustomer(false)
      setNewCustomerName("")
      setNewCustomerLocalPhone("")
      setMessage(`${result.customer.name} added and selected for this bill.`)
      await onDataChanged()
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to add customer.",
      )
    } finally {
      setBusy(false)
    }
  }

  const saveSettings = async (event: FormEvent) => {
    event.preventDefault()
    if (!settingsReady || busy) return
    if (!validStockMovementRules(settingsDraft.stockMovementRules)) {
      setMessage("Stock movement days must increase from Fast to Slow to Dead. Enter a Fast percentage above 0% and a valid Slow range (minimum no greater than maximum).")
      return
    }
    setBusy(true)
    setMessage("")
    try {
      const barcodeLabel = normalizeBarcodeLabelSettings(
        settingsDraft.barcodeLabel,
      )
      const submitted = { ...settingsDraft, barcodeLabel }
      const result = await apiRequest<{ settings: BillingSettings }>(
        "/billing/settings",
        {
          method: "PUT",
          body: JSON.stringify(submitted),
        },
      )
      if (!result.settings || !billingSettingsWereSaved(submitted, result.settings)) {
        throw new Error(
          "The server returned different billing settings than submitted. Your edits are still in the form. Reload Billing to see what was saved.",
        )
      }
      const savedSettings = normalizeBillingSettings(result.settings, submitted)
      setSettings(savedSettings)
      setSettingsDraft(savedSettings)
      setPlaceOfSupply(savedSettings.stateCode)
      setMessage("Billing settings saved.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to save settings.",
      )
    } finally {
      setBusy(false)
    }
  }

  const addCustomCatalogField = () => {
    const field = newCustomField.trim().slice(0, 40)
    if (!field) return
    if (field.toLowerCase() === "stock added date") {
      setMessage("Stock Added Date is reserved for Excel stock movement tracking.")
      return
    }
    if (settingsDraft.catalogCustomFields.length >= 12) {
      setMessage("You can add up to 12 custom catalog fields.")
      return
    }
    if (
      settingsDraft.catalogCustomFields.some(
        (current) => current.toLowerCase() === field.toLowerCase(),
      )
    ) {
      setMessage("That custom catalog field already exists.")
      return
    }
    setSettingsDraft({
      ...settingsDraft,
      catalogCustomFields: [...settingsDraft.catalogCustomFields, field],
    })
    setNewCustomField("")
  }

  const addCustomCatalogOption = (field: string) => {
    const value = (newCustomCatalogOption[field] ?? "").trim().slice(0, 80)
    if (!value) return
    const current = settingsDraft.catalogCustomOptions[field] ?? []
    if (current.length >= 60) {
      setMessage("You can add up to 60 values per catalog option.")
      return
    }
    if (current.some((option) => option.toLowerCase() === value.toLowerCase()))
      return
    setSettingsDraft({
      ...settingsDraft,
      catalogCustomOptions: {
        ...settingsDraft.catalogCustomOptions,
        [field]: [...current, value],
      },
    })
    setNewCustomCatalogOption((options) => ({ ...options, [field]: "" }))
  }

  const removeCustomCatalogOption = (field: string, value: string) => {
    setSettingsDraft({
      ...settingsDraft,
      catalogCustomOptions: {
        ...settingsDraft.catalogCustomOptions,
        [field]: (settingsDraft.catalogCustomOptions[field] ?? []).filter(
          (option) => option !== value,
        ),
      },
    })
  }

  const addCatalogOption = (
    group: "brands" | "designs" | "sizes" | "categories",
  ) => {
    const value = (newCatalogOption[group] ?? "").trim().slice(0, 80)
    if (!value) return
    const current = settingsDraft.catalogOptions[group]
    if (current.length >= 60) {
      setMessage("You can add up to 60 values per catalog option.")
      return
    }
    if (
      current.some(
        (item) => String(item).toLowerCase() === String(value).toLowerCase(),
      )
    )
      return
    setSettingsDraft({
      ...settingsDraft,
      catalogOptions: {
        ...settingsDraft.catalogOptions,
        [group]: [...current, value],
      },
    })
    setNewCatalogOption((options) => ({ ...options, [group]: "" }))
  }

  const removeCatalogOption = (
    group: "brands" | "designs" | "sizes" | "categories",
    value: string,
  ) => {
    setSettingsDraft({
      ...settingsDraft,
      catalogOptions: {
        ...settingsDraft.catalogOptions,
        [group]: (settingsDraft.catalogOptions[
          group
        ] as Array<string | number>).filter((item) => item !== value),
      },
    })
  }

  const saveCatalogItem = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage("")
    try {
      const path = catalogDraft.id
        ? `/billing/catalog/${catalogDraft.id}`
        : "/billing/catalog"
      const result = await apiRequest<{ item: CatalogItem }>(path, {
        method: catalogDraft.id ? "PUT" : "POST",
        body: JSON.stringify(catalogDraft),
      })
      const savedItem = normalizeCatalogItem(result.item)
      const discountPersisted =
        savedItem.discountType === catalogDraft.discountType &&
        Math.abs(savedItem.discountValue - catalogDraft.discountValue) < 0.01
      if (!discountPersisted) {
        throw new Error(
          "The automatic discount was not saved by the server. Apply migration 20260318000000_catalog_automatic_discounts.sql and redeploy the Supabase Edge Function, then save the item again.",
        )
      }
      if (!catalogDraft.id && !worker) {
        const template = createCatalogRepeatTemplate(savedItem)
        setCatalogRepeatTemplates((current) => ({ ...current, [merchant.id]: template }))
        writeCatalogRepeatTemplate(merchant.id, template)
      }
      setCatalogDraft(emptyCatalogItem(merchant.id))
      setShowCatalogEditor(false)
      setCatalogRepeatMode(null)
      await loadCatalog()
      setMessage("Catalog item saved.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to save item.",
      )
    } finally {
      setBusy(false)
    }
  }

  const downloadCatalogImportTemplate = async () => {
    const { downloadCatalogTemplate } = await import("./billing/catalogExcel")
    await downloadCatalogTemplate(settingsDraft.catalogCustomFields)
  }

  const exportCatalogItems = async () => {
    setCatalogExporting(true)
    setMessage("")
    try {
      const items = await fetchAllCatalogItems()
      const { downloadCatalogExport } = await import("./billing/catalogExcel")
      await downloadCatalogExport(items, settingsDraft.catalogCustomFields)
      setCatalog(items)
      setMessage(
        `${items.length} catalog item${
          items.length === 1 ? "" : "s"
        } exported.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to export catalog items.",
      )
    } finally {
      setCatalogExporting(false)
    }
  }

  const downloadCatalogEditExcel = async () => {
    setCatalogExporting(true)
    setMessage("")
    try {
      const items = await fetchAllCatalogItems()
      const { downloadCatalogEditWorkbook } = await import(
        "./billing/catalogExcel"
      )
      await downloadCatalogEditWorkbook(
        items,
        settingsDraft.catalogCustomFields,
      )
      setCatalog(items)
      setMessage(
        `${items.length} catalog item${
          items.length === 1 ? "" : "s"
        } prepared for bulk editing.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to prepare the bulk-edit Excel.",
      )
    } finally {
      setCatalogExporting(false)
    }
  }

  const selectCatalogImportFile = async (
    event: ChangeEvent<HTMLInputElement>,
    mode: "create" | "edit" = "create",
  ) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    if (!file.name.toLowerCase().endsWith(".xlsx")) {
      setMessage("Choose an Excel .xlsx file.")
      return
    }
    setMessage("")
    try {
      const { parseCatalogWorkbook } = await import("./billing/catalogExcel")
      const result = await parseCatalogWorkbook(
        await file.arrayBuffer(),
        settingsDraft.catalogCustomFields,
        mode === "edit",
      )
      setCatalogImportMode(mode)
      setCatalogImportRows(result.rows)
      setCatalogImportErrors(result.errors)
      setCatalogImportFileName(file.name)
      setShowCatalogEditor(false)
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to read the Excel workbook.",
      )
    }
  }

  const cancelCatalogImport = () => {
    setCatalogImportRows([])
    setCatalogImportErrors([])
    setCatalogImportFileName("")
    setCatalogImportProgress("")
    setCatalogImportMode("create")
  }

  const importCatalogWorkbook = async () => {
    setBusy(true)
    setMessage("")
    try {
      let importedCount = 0
      let serverErrors: CatalogImportError[] = []
      let optionSyncWarning = ""
      if (catalogImportRows.length > 0) {
        const batchSize = 500
        const batchCount = Math.ceil(catalogImportRows.length / batchSize)
        for (let batchIndex = 0; batchIndex < batchCount; batchIndex += 1) {
          const start = batchIndex * batchSize
          const rows = catalogImportRows.slice(start, start + batchSize)
          setCatalogImportProgress(
            `${
              catalogImportMode === "edit" ? "Updating" : "Importing"
            } ${start + 1}–${start + rows.length} of ${catalogImportRows.length}`,
          )
          const result = await apiRequest<{
            importedCount: number
            updatedCount?: number
            errors: CatalogImportError[]
            settings?: BillingSettings
            optionSyncWarning?: string
          }>(
            catalogImportMode === "edit"
              ? "/billing/catalog/bulk-edit"
              : "/billing/catalog/bulk",
            {
              method: "POST",
              body: JSON.stringify({
                businessId: merchant.id,
                rows,
              }),
            },
          )
          importedCount +=
            catalogImportMode === "edit"
              ? (result.updatedCount ?? 0)
              : result.importedCount
          serverErrors.push(...(result.errors ?? []))
          if (result.settings) {
            const savedSettings = normalizeBillingSettings(
              result.settings,
              settingsDraft,
            )
            setSettings(savedSettings)
            setSettingsDraft(savedSettings)
          }
          if (result.optionSyncWarning)
            optionSyncWarning = result.optionSyncWarning
        }
      }
      const errors = [...catalogImportErrors, ...serverErrors]
      if (errors.length > 0) {
        const { downloadCatalogErrorWorkbook } = await import(
          "./billing/catalogExcel"
        )
        await downloadCatalogErrorWorkbook(errors, catalogImportFileName)
      }
      cancelCatalogImport()
      await loadCatalog()
      setMessage(
        `${importedCount} product${importedCount === 1 ? "" : "s"} ${
          catalogImportMode === "edit" ? "updated" : "imported"
        }.${
          errors.length > 0
            ? ` ${errors.length} rejected row${
                errors.length === 1 ? "" : "s"
              } downloaded in the error Excel.`
            : ""
        }${optionSyncWarning ? ` ${optionSyncWarning}` : ""}`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to import the catalog.",
      )
    } finally {
      setCatalogImportProgress("")
      setBusy(false)
    }
  }

  const deleteEntireCatalog = async (event: FormEvent) => {
    event.preventDefault()
    if (!catalogDeletePin) {
      setMessage("Enter the stock-list deletion password.")
      return
    }
    if (
      !window.confirm(
        "Delete every catalog item? This cannot be undone. Invoices, customers, settings, and other business data will not be deleted.",
      )
    )
      return
    setCatalogDeleting(true)
    setMessage("")
    try {
      const result = await apiRequest<{ deletedCount: number }>(
        "/billing/catalog",
        {
          method: "DELETE",
          body: JSON.stringify({
            businessId: merchant.id,
            pin: catalogDeletePin,
          }),
        },
      )
      setCatalog([])
      setCart((lines) => lines.filter((line) => !line.catalogItemId))
      setCatalogDraft(emptyCatalogItem(merchant.id))
      setShowCatalogEditor(false)
      cancelCatalogImport()
      setCatalogDeletePin("")
      setShowDeleteCatalog(false)
      setMessage(
        `${result.deletedCount} catalog item${
          result.deletedCount === 1 ? "" : "s"
        } deleted. No invoices, customers, settings, or other data were changed.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to delete the stock list.",
      )
    } finally {
      setCatalogDeleting(false)
    }
  }

  const addPayment = () =>
    setPayments((items) => [
      ...items,
      { id: crypto.randomUUID(), mode: "upi", amountPaise: 0 },
    ])

  const addByBarcode = (value: string) => {
    const cleaned = value.trim()
    if (!cleaned) return
    const item = findActiveBarcodeItem(catalog, cleaned)
    if (!item) {
      setMessage(`No active catalog item matches barcode ${cleaned}.`)
      return
    }
    setCart((lines) => [
      ...lines,
      toCartLine(item, returnMode ? "return" : "purchase"),
    ])
    setBarcodeScan("")
    setMessage(`${item.name} added from barcode.`)
  }

  useEffect(() => {
    const cleaned = barcodeScan.trim()
    if (!cleaned) return
    const exactMatch = catalog.some(
      (item) => item.active && item.barcode === cleaned,
    )
    if (!exactMatch) return
    const timer = window.setTimeout(() => addByBarcode(cleaned), 120)
    return () => window.clearTimeout(timer)
  }, [barcodeScan, catalog, returnMode])

  useEffect(() => {
    if (view !== "checkout") return
    const captureHardwareScanner = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.matches("input, textarea, select, [contenteditable='true']"))
        return
      const now = Date.now()
      if (event.key === "Enter") {
        const scanned = hardwareScanBuffer.current
        const isScannerSpeed = now - hardwareScanAt.current < 140
        hardwareScanBuffer.current = ""
        if (isScannerSpeed && scanned.length >= 4) addByBarcode(scanned)
        return
      }
      if (event.key.length !== 1 || !/^[A-Za-z0-9:_-]$/.test(event.key)) return
      if (now - hardwareScanAt.current > 90) hardwareScanBuffer.current = ""
      hardwareScanBuffer.current += event.key
      hardwareScanAt.current = now
    }
    window.addEventListener("keydown", captureHardwareScanner)
    return () => window.removeEventListener("keydown", captureHardwareScanner)
  }, [view, catalog, returnMode])

  useEffect(() => {
    if (!showBarcodeScanner || !scannerVideo.current) return
    const reader = new BrowserMultiFormatReader()
    let stopped = false
    let controls: { stop: () => void } | undefined
    reader
      .decodeFromVideoDevice(
        undefined,
        scannerVideo.current,
        (result, _error, scannerControls) => {
          controls = scannerControls
          if (!result || stopped) return
          stopped = true
          scannerControls.stop()
          setShowBarcodeScanner(false)
          addByBarcode(result.getText())
        },
      )
      .then((nextControls) => {
        controls = nextControls
      })
      .catch((error) => {
        setShowBarcodeScanner(false)
        setMessage(
          error instanceof Error
            ? error.message
            : "Unable to open the barcode camera.",
        )
      })
    return () => {
      stopped = true
      controls?.stop()
    }
  }, [showBarcodeScanner, catalog, returnMode])

  const printCatalogBarcode = () => {
    if (!catalogDraft.barcode) return
    const label = normalizeBarcodeLabelSettings(settingsDraft.barcodeLabel)
    const { sheetWidthMm, sheetHeightMm, stickersPerSheet } = label
    const stickerWidthMm = sheetWidthMm / stickersPerSheet
    const { paddingMm, barcodeHeightMm, barcodeModuleWidth, textSizePt } = label
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    try {
      JsBarcode(svg, catalogDraft.barcode, {
        format: "CODE128",
        displayValue: label.showBarcodeValue,
        width: barcodeModuleWidth,
        height: Math.round(barcodeHeightMm * 3.78),
        fontSize: Math.max(9, Math.round(textSizePt * 1.25)),
        textMargin: 1,
        margin: 0,
      })
    } catch {
      setMessage("Enter a valid barcode before printing.")
      return
    }
    const popup = window.open("", "_blank", "width=520,height=420")
    if (!popup) return
    trackPrint("catalog.barcode")
    const safeName = (catalogDraft.name || "Catalog item")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;")
    const escapeLabelText = (value: unknown) =>
      String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;")
    const safeBusinessName = escapeLabelText(
      label.businessName || settingsDraft.legalName || merchant.name,
    )
    const details = [
      label.customText.trim(),
      label.showBrand && catalogDraft.brand
        ? `Brand: ${catalogDraft.brand}`
        : "",
      label.showSize && catalogDraft.size ? `Size: ${catalogDraft.size}` : "",
      label.showSku && catalogDraft.sku ? `SKU: ${catalogDraft.sku}` : "",
      label.showHsn && catalogDraft.hsnSac
        ? `HSN/SAC: ${catalogDraft.hsnSac}`
        : "",
    ].filter(Boolean)
    const sticker = `
      <section class="sticker">
        ${
          label.showBusinessName && safeBusinessName
            ? `<strong class="business-name">${safeBusinessName}</strong>`
            : ""
        }
        ${label.showName ? `<b>${safeName}</b>` : ""}
        ${svg.outerHTML}
        ${
          label.showPrice
            ? `<div class="price">MRP ${escapeLabelText(formatInr(catalogDraft.pricePaise))}</div>`
            : ""
        }
        ${
          details.length
            ? `<div class="details">${details
                .map((detail) => `<span>${escapeLabelText(detail)}</span>`)
                .join("")}</div>`
            : ""
        }
      </section>`
    popup.document.write(`
      <!doctype html>
      <html>
        <head>
          <meta charset="utf-8">
          <title>${safeName}</title>
          <style>
            @page { size: ${sheetWidthMm}mm ${sheetHeightMm}mm; margin: 0; }
            * { box-sizing: border-box; }
            html, body {
              width: ${sheetWidthMm}mm;
              height: ${sheetHeightMm}mm;
              margin: 0;
              padding: 0;
              overflow: hidden;
              background: #fff;
            }
            body {
              color: #000;
              font-family: Arial, Helvetica, sans-serif;
              print-color-adjust: exact;
              -webkit-print-color-adjust: exact;
            }
            .sheet {
              display: grid;
              width: ${sheetWidthMm}mm;
              height: ${sheetHeightMm}mm;
              grid-template-columns: repeat(${stickersPerSheet}, ${stickerWidthMm}mm);
            }
            .sticker {
              display: flex;
              container-type: inline-size;
              width: ${stickerWidthMm}mm;
              height: ${sheetHeightMm}mm;
              flex-direction: column;
              place-items: center;
              align-items: center;
              justify-content: center;
              gap: .35mm;
              overflow: hidden;
              padding: ${paddingMm}mm;
              text-align: center;
            }
            b {
              display: block;
              width: 100%;
              overflow: hidden;
              font-size: ${textSizePt}pt;
              line-height: 1.1;
              text-overflow: ellipsis;
              white-space: nowrap;
            }
            .business-name {
              display: block;
              width: 100%;
              overflow: hidden;
              font-size: ${Math.max(6, textSizePt + 1)}pt;
              line-height: 1.1;
              text-overflow: ellipsis;
              white-space: nowrap;
            }
            svg {
              display: block;
              width: auto;
              max-width: ${Math.max(5, stickerWidthMm - paddingMm * 2)}mm;
              height: ${barcodeHeightMm}mm;
              max-height: ${barcodeHeightMm}mm;
              flex: 0 1 auto;
            }
            .price {
              flex: none;
              width: 100%;
              font-size: ${barcodeLabelPriceSize(label.mrpSizePt)};
              font-weight: 800;
              line-height: 1.05;
              overflow-wrap: anywhere;
            }
            .details {
              display: flex;
              width: 100%;
              align-items: center;
              justify-content: center;
              gap: 1.2mm;
              overflow: hidden;
              font-size: ${Math.max(5, textSizePt - 1)}pt;
              line-height: 1.1;
              white-space: nowrap;
            }
            .details span {
              overflow: hidden;
              text-overflow: ellipsis;
            }
          </style>
        </head>
        <body>
          <main class="sheet">${Array.from({ length: stickersPerSheet }, () => sticker).join("")}</main>
        </body>
      </html>`)
    popup.document.close()
    popup.focus()
    popup.print()
  }

  const addCustomItem = () => {
    if (!customName.trim() || !customHsn.trim() || !customPrice) {
      setMessage("Custom items need a name, HSN/SAC, and price.")
      return
    }
    setCart((lines) => [
      ...lines,
      {
        id: crypto.randomUUID(),
        lineType: returnMode ? "return" : "purchase",
        itemType: "product",
        name: customName.trim(),
        hsnSac: customHsn.trim(),
        unit: "unit",
        quantity: 1,
        unitPricePaise: rupeesToPaise(customPrice),
        gstRateBps: customGstRate,
        priceIncludesTax: true,
        lineDiscountPaise: 0,
      },
    ])
    setCustomName("")
    setCustomHsn("")
    setCustomPrice("")
  }

  const verifyRewardCode = async () => {
    if (busy || !rewardCode.trim()) return
    setBusy(true)
    setRewardCodeMessage("")
    try {
      const result = await apiRequest<{ kind: "ordinary" } | { kind: "coupon"; code: string; coupon: RewardCoupon }>("/billing/verify-claim", {
        method: "POST",
        body: JSON.stringify({ businessId: merchant.id, code: rewardCode, customer, lines: cart, cartDiscountPaise: combinedCartDiscountPaise, couponAlreadyApplied: Boolean(appliedCoupon) }),
      })
      if (result.kind === "coupon" && customer) {
        setAppliedCoupon({ code: result.code, coupon: result.coupon, customerId: customer.id, businessId: merchant.id })
        setRewardCodeMessage("")
      } else {
        setRewardCodeMessage("Reward verified and marked used. Bill and payments unchanged.")
      }
      setRewardCode("")
    } catch (error) {
      setRewardCodeMessage(error instanceof Error ? error.message : "Could not verify the claim code.")
    } finally {
      setBusy(false)
    }
  }

  const finalizeInvoice = async () => {
    if (payLater && (!canPayLater || remainingPaise <= 0)) return
    if (appliedCoupon && !couponDiscountPaise) {
      setRewardCodeMessage("Remove this coupon or restore an eligible sale for the matching customer before saving.")
      return
    }
    if (!settings) {
      if (worker) setMessage("Ask the business owner to complete billing setup before you create a bill.")
      else setView("settings")
      return
    }
    setBusy(true)
    setMessage("")
    try {
      const sale = {
        businessId: merchant.id,
        lines: cart,
        cartDiscountPaise: combinedCartDiscountPaise,
        placeOfSupplyCode: placeOfSupply || settings.stateCode,
        customer,
        payLater,
        payments: totals.totalPaise === 0 ? [] : upfrontPayments,
        expectedTotalPaise: totals.totalPaise,
        ...(activeCoupon ? { couponCode: activeCoupon.code, expectedCouponDiscountPaise: couponDiscountPaise } : {}),
      }
      const snapshot = JSON.stringify(sale)
      if (payLater && finalizeAttempt.current?.snapshot !== snapshot) {
        const result = await apiRequest<{ splitPayLaterReady?: boolean; quote: { totalPaise: number } }>("/billing/quote", {
          method: "POST",
          body: JSON.stringify({
            businessId: sale.businessId,
            lines: sale.lines,
            cartDiscountPaise: sale.cartDiscountPaise,
            placeOfSupplyCode: sale.placeOfSupplyCode,
            payLater: true,
            customer: sale.customer,
            couponCode: sale.couponCode,
          }),
        })
        verifyPayLaterQuote(result, sale.expectedTotalPaise)
      }
      if (finalizeAttempt.current?.snapshot !== snapshot)
        finalizeAttempt.current = { snapshot, key: crypto.randomUUID() }
      const result = await apiRequest<{
        invoice: BillingInvoiceSummary
        pointsAwarded: number
      }>("/billing/invoices", {
        method: "POST",
        body: JSON.stringify({ ...sale, idempotencyKey: finalizeAttempt.current.key }),
      })
      setLastInvoice(result.invoice)
      setCompletedTotals(totals)
      setCompletedPayments(sale.payments)
      setMessage(
        `${result.invoice.invoiceNumber} created${outstandingAmount(result.invoice) ? ` · ${formatInr(outstandingAmount(result.invoice))} due` : ""}. ${result.pointsAwarded} loyalty points awarded.`,
      )
      refreshSales()
      await Promise.all([loadCatalog(), onDataChanged()])
      loadSoldReport().catch(() => {
        // The completed invoice remains valid if reporting is temporarily unavailable.
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to finalize invoice."
      setMessage(
        payLater && message === "Payment amounts must exactly match the bill total."
          ? payLaterUpdateMessage
          : message,
      )
    } finally {
      setBusy(false)
    }
  }

  const resetSale = () => {
    finalizeAttempt.current = null
    setCart([])
    setCartDiscount("")
    setCartDiscountPercent("")
    setRewardCode("")
    setRewardCodeMessage("")
    setAppliedCoupon(null)
    setCustomer(null)
    setCustomerSelectionSource(null)
    setCustomerQuery("")
    setCustomers([])
    setPayments([{ id: crypto.randomUUID(), mode: "cash", amountPaise: 0 }])
    setDeferredRowId(null)
    setCompletedPayments([])
    setReturnMode(false)
    setLastInvoice(null)
    setCompletedTotals(null)
    setMessage("")
  }

  const openInvoice = async (id: string, edit = false, explicit = true) => {
    if (!selectedSale && document.activeElement instanceof HTMLElement)
      invoiceOpener.current = document.activeElement
    setBusy(true)
    try {
      const result = await apiRequest<any>(
        `/billing/invoices/${id}?businessId=${merchant.id}`,
        explicit ? { headers: { "X-Worker-Activity": "explicit" } } : {},
      )
      setSelectedSale(result)
      setInvoiceEditLines(result.items.map(invoiceItemToCartLine))
      setInvoiceEditDiscount(
        String(Number(result.invoice.cart_discount_paise ?? 0) / 100 || ""),
      )
      setInvoiceDiscountMode("amount")
      setInvoiceCatalogItem("")
      setInvoiceEditError("")
      setSettlementError("")
      setSettlementMode("cash")
      resetInvoiceScanner()
      setEditingInvoice(edit && !result.invoice.coupon_discount_paise && !result.invoice.pay_later && result.payments.length === 1 && result.creditNotes.length === 0)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to load invoice.",
      )
    } finally {
      setBusy(false)
    }
  }

  const settlePayLater = async () => {
    const invoice = selectedSale?.invoice
    if (worker || busy || !invoice?.pay_later || invoice.pay_later_paid_at) return
    const amountDue = historicalOutstanding(invoice)
    if (!window.confirm(`Record the remaining ${formatInr(amountDue)} received for ${invoice.invoice_number} via ${settlementMode.toUpperCase()}? This does not charge the customer.`)) return
    setBusy(true)
    setSettlementError("")
    try {
      const { invoice: updated } = await ownerApiRequest<{ invoice: BillingInvoiceSummary }>(
        `/billing/invoices/${invoice.id}/settle-pay-later`,
        { method: "POST", body: JSON.stringify({ businessId: merchant.id, mode: settlementMode }) },
      )
      if (lastInvoice?.id === updated.id) {
        setLastInvoice(updated)
        setCompletedPayments([...historicalInvoicePayments(selectedSale), { id: crypto.randomUUID(), mode: settlementMode, amountPaise: amountDue }])
      }
      refreshSales()
      setOutstandingBills((rows) => rows?.filter((row) => row.id !== updated.id) ?? null)
      setOutstandingRefresh((current) => current + 1)
      // Close the stale invoice details immediately; no repeat settlement action is offered.
      closeInvoice()
      setMessage(`${updated.invoiceNumber} marked paid via ${settlementMode.toUpperCase()}.`)
    } catch (error) {
      setSettlementError(error instanceof Error ? error.message : "Unable to record payment.")
    } finally {
      setBusy(false)
    }
  }

  const beginInvoiceEditing = () => {
    if (!selectedSale?.invoice || selectedSale.invoice.pay_later || selectedSale.invoice.coupon_discount_paise) return
    setInvoiceEditLines(selectedSale.items.map(invoiceItemToCartLine))
    setInvoiceEditDiscount(
      String(Number(selectedSale.invoice.cart_discount_paise ?? 0) / 100 || ""),
    )
    setInvoiceDiscountMode("amount")
    setInvoiceCatalogItem("")
    setInvoiceEditError("")
    resetInvoiceScanner()
    setEditingInvoice(true)
  }

  const addInvoiceCatalogItem = (catalogItemId: string) => {
    const item = catalog.find(
      (candidate) => candidate.id === catalogItemId && candidate.active,
    )
    if (!item) return
    setInvoiceEditLines((lines) => lines.length >= 100 ? lines : [...lines, toCartLine(item)])
    setInvoiceCatalogItem("")
    setInvoiceEditError("")
  }

  const resetInvoiceScanner = () => {
    setInvoiceCameraOpen(false)
    setInvoiceBarcode("")
    setInvoiceBarcodeStatus(null)
  }

  const addInvoiceBarcode = (value: string) => {
    if (!editingInvoice || !activeInvoiceId || busy) return
    if (invoiceEditLines.length >= 100) {
      setInvoiceBarcodeStatus({ text: "This bill has reached the 100-item limit.", error: true })
      return
    }
    const item = findActiveBarcodeItem(catalog, value)
    if (!item) {
      setInvoiceBarcodeStatus({ text: value.trim() ? `No active catalog item matches ${value.trim()}.` : "Scan or enter a barcode.", error: true })
      invoiceBarcodeField.current?.select()
      return
    }
    addInvoiceCatalogItem(item.id)
    setInvoiceBarcode("")
    setInvoiceBarcodeStatus({ text: `${item.name} added to this bill.` })
    invoiceBarcodeField.current?.focus()
  }

  const onInvoiceCameraRead = useEffectEvent((value: string) => {
    setInvoiceCameraOpen(false)
    addInvoiceBarcode(value)
    invoiceBarcodeField.current?.focus()
  })
  const onInvoiceCameraError = useEffectEvent(() => {
    setInvoiceCameraOpen(false)
    setInvoiceBarcodeStatus({ text: "Couldn’t open the camera. Check camera permissions or enter the barcode instead.", error: true })
    invoiceBarcodeField.current?.focus()
  })
  useEffect(() => {
    const video = invoiceCameraVideo.current
    if (!invoiceCameraOpen || !editingInvoice || !activeInvoiceId || !video) return
    let stopped = false
    let controls: { stop: () => void } | undefined
    new BrowserMultiFormatReader().decodeFromVideoDevice(undefined, video, (result, _error, scanner) => {
      if (stopped) { scanner.stop(); return }
      controls = scanner
      if (!result) return
      stopped = true
      scanner.stop()
      onInvoiceCameraRead(result.getText())
    }).then((scanner) => {
      if (stopped) scanner.stop()
      else controls = scanner
    }).catch(() => {
      if (!stopped) onInvoiceCameraError()
    })
    return () => { stopped = true; controls?.stop() }
  }, [activeInvoiceId, editingInvoice, invoiceCameraOpen])

  const saveInvoiceEdits = async (printWidth?: ThermalReceiptFormat) => {
    if (!selectedSale?.invoice || busy) return
    if (!invoiceEditLines.length || invoiceEditLines.some((line) => !Number.isFinite(line.quantity) || line.quantity < 0.001)) {
      setInvoiceEditError("Keep at least one item and enter a quantity of at least 0.001 for every item.")
      return
    }
    if (Number(invoiceEditDiscount) < 0 || (invoiceDiscountMode === "percent" && Number(invoiceEditDiscount) > 100)) {
      setInvoiceEditError(invoiceDiscountMode === "percent" ? "Enter a discount between 0% and 100%." : "Enter a discount of ₹0 or more.")
      return
    }
    if (invoiceEditTotals.totalPaise <= 0) {
      setInvoiceEditError("An edited paid bill must still have a total above ₹0. Reduce the discount or add another item.")
      return
    }
    // Open during the click so the browser won't block printing after the save.
    const printWindow = printWidth ? openThermalPrintWindow(printWidth) : null
    if (printWidth && !printWindow) {
      setInvoiceEditError("Allow pop-ups to save and print, or choose Save and close bill.")
      return
    }
    setBusy(true)
    setInvoiceCameraOpen(false)
    setMessage("")
    setInvoiceEditError("")
    const { id, invoice_number: invoiceNumber } = selectedSale.invoice
    try {
      await apiRequest(`/billing/invoices/${id}`, {
        method: "PUT",
        body: JSON.stringify({
          businessId: merchant.id,
          lines: invoiceEditLines,
          cartDiscountPaise: editDiscountPaise,
        }),
      })
      refreshSales()
      setEditingInvoice(false)
      setSelectedSale(null)
      let saveMessage = `${invoiceNumber} updated and closed.`
      if (printWidth && printWindow) {
        try {
          const updatedSale = await apiRequest<any>(`/billing/invoices/${id}?businessId=${merchant.id}`)
          if (!printSaleReceipt(updatedSale, printWidth, printWindow))
            saveMessage = `${invoiceNumber} was saved. Reopen it in Sales to print again.`
        } catch {
          printWindow.close()
          saveMessage = `${invoiceNumber} was saved, but the print preview could not load. Reopen it in Sales to print again.`
        }
      }
      setMessage(saveMessage)
      const refresh = await Promise.allSettled([
        loadCatalog(), onDataChanged(),
      ])
      if (refresh.some((result) => result.status === "rejected"))
        setMessage(`${saveMessage} Refresh Sales to reload the latest data.`)
    } catch (error) {
      printWindow?.close()
      setInvoiceEditError(
        error instanceof Error ? error.message : "Unable to update invoice.",
      )
    } finally {
      setBusy(false)
    }
  }

  const closeInvoice = () => {
    if (busy || (editingInvoice && !window.confirm("Close this bill without saving your changes?"))) return
    setEditingInvoice(false)
    resetInvoiceScanner()
    setSelectedSale(null)
  }

  const deleteInvoice = async (id: string, invoiceNumber: string) => {
    if (
      !window.confirm(
        `Delete ${invoiceNumber}? This will restore its product stock, reverse awarded points, and remove its amount from sales reports. This cannot be undone.`,
      )
    )
      return
    setBusy(true)
    setMessage("")
    try {
      await apiRequest(`/billing/invoices/${id}`, {
        method: "DELETE",
        body: JSON.stringify({ businessId: merchant.id }),
      })
      if (lastInvoice?.id === id) setLastInvoice(null)
      setSelectedSale(null)
      setEditingInvoice(false)
      refreshSales()
      await Promise.all([
        loadCatalog(),
        loadSoldReport().catch(() => undefined),
        onDataChanged(),
      ])
      setMessage(
        `${invoiceNumber} deleted. Stock and sales reports were updated.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to delete invoice.",
      )
    } finally {
      setBusy(false)
    }
  }

  const refundInvoice = async () => {
    if (!selectedSale?.invoice) return
    if (
      !window.confirm(
        `Create a full credit note for ${selectedSale.invoice.invoice_number}?`,
      )
    )
      return
    setBusy(true)
    try {
      await apiRequest(
        `/billing/invoices/${selectedSale.invoice.id}/credit-notes`,
        {
          method: "POST",
          body: JSON.stringify({
            businessId: merchant.id,
            reason: "Customer refund",
            refundMode: "cash",
            idempotencyKey: crypto.randomUUID(),
            items: selectedSale.items.map((item: any) => ({
              invoiceItemId: item.id,
              quantity: Number(item.quantity),
            })),
          }),
        },
      )
      refreshSales()
      await Promise.all([
        openInvoice(selectedSale.invoice.id, false, false),
        loadCatalog(),
        onDataChanged(),
      ])
      setMessage("Credit note created and loyalty points reversed.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to refund invoice.",
      )
    } finally {
      setBusy(false)
    }
  }

  const openThermalReceipt = (
    data: ThermalReceiptData,
    width: ThermalReceiptFormat,
    popup?: Window,
  ) => {
    const barcodes = new Map(catalog.flatMap((item) => item.barcode ? [[item.id, item.barcode] as const] : []))
    if (printThermalReceipt({ ...data, catalogBarcodes: barcodes }, width, popup)) return true
    setMessage("Allow popups for this site to print the receipt.")
    return false
  }

  const printEstimate = (width: ThermalReceiptFormat) => {
    if (!settings || !totals.lines.length || busy) return
    const opened = openThermalReceipt({
      kind: "estimate",
      seller: receiptSellerFromSettings(settings),
      createdAt: new Date().toISOString(),
      placeOfSupplyCode: placeOfSupply || settings.stateCode,
      customerName: customer?.name,
      customerPhone: customer?.phone,
      totals,
      footerNote: settings.receiptFooter,
    }, width)
    if (opened) trackPrint("estimate.print")
  }

  const printReceipt = (width: ThermalReceiptFormat) => {
    if (!lastInvoice || !settings || !completedTotals) return
    trackPrint("invoice.print", lastInvoice.id)
    openThermalReceipt(
      {
        seller: receiptSellerFromSettings(settings),
        invoiceNumber: lastInvoice.invoiceNumber,
        createdAt: lastInvoice.createdAt,
        status: lastInvoice.status,
        amountDuePaise: outstandingAmount(lastInvoice),
        placeOfSupplyCode: placeOfSupply || settings.stateCode,
        customerName: lastInvoice.customerName,
        customerPhone: lastInvoice.customerPhone,
        totals: completedTotals,
        payments: completedPayments,
        pointsAwarded: lastInvoice.pointsAwarded,
        pointsReversed: lastInvoice.pointsReversed,
        footerNote: settings.receiptFooter,
      },
      width,
    )
  }

  const printSaleReceipt = (sale: typeof selectedSale, width: ThermalReceiptFormat, popup?: Window) => {
    if (!sale?.invoice || !settings) return false
    const invoice = sale.invoice
    const snapshot =
      invoice.seller_snapshot && typeof invoice.seller_snapshot === "object"
        ? invoice.seller_snapshot
        : {}
    const fallbackSeller = receiptSellerFromSettings(settings)
    const seller: ThermalReceiptSeller = {
      legalName: snapshot.legalName || fallbackSeller.legalName,
      gstin: snapshot.gstin || fallbackSeller.gstin,
      addressLine1: snapshot.addressLine1 || fallbackSeller.addressLine1,
      addressLine2: snapshot.addressLine2 || fallbackSeller.addressLine2,
      city: snapshot.city || fallbackSeller.city,
      stateName: snapshot.stateName || fallbackSeller.stateName,
      postalCode: snapshot.postalCode || fallbackSeller.postalCode,
    }
    const opened = openThermalReceipt(
      {
        seller,
        invoiceNumber: invoice.invoice_number,
        createdAt: invoice.created_at,
        status: invoice.status,
        amountDuePaise: historicalOutstanding(invoice),
        placeOfSupplyCode: invoice.place_of_supply_code,
        customerName: invoice.customer_name,
        customerPhone: invoice.customer_phone,
        totals: historicalInvoiceTotals(sale),
        payments: historicalInvoicePayments(sale),
        pointsAwarded: Number(invoice.points_awarded),
        pointsReversed: Number(invoice.points_reversed),
        refundedPaise: Number(invoice.refunded_paise),
        footerNote: snapshot.receiptFooter ?? settings.receiptFooter,
        creditNoteNumbers: sale.creditNotes.map(
          (note: any) => note.credit_note_number,
        ),
      },
      width,
      popup,
    )
    if (opened) trackPrint("invoice.print", invoice.id)
    return opened
  }

  return (
    <div className="billing-workspace">
      <header className="billing-workspace-header">
        <button className="billing-back" onClick={onClose}>
          ← Back to business
        </button>
        <div>
          <strong>Billing & POS</strong>
          <span>{merchant.name}</span>
        </div>
        <nav>
          {([
            "checkout",
            "catalog",
            "sales",
            "report",
            "settings",
          ] as View[]).filter((item) => !worker || (item !== "report" && item !== "settings")).map((item) => (
            <button
              key={item}
              className={view === item ? "active" : ""}
              onClick={() => {
                if (view !== item && item === "sales") trackPrint("billing.sales.open")
                setView(item)
              }}
            >
              {item}
            </button>
          ))}
        </nav>
      </header>
      <main className="billing-workspace-main">
        {initialBillingError && (
          <div className="billing-message" role="alert">
            <p>{initialBillingError}</p>
            <button type="button" className="btn mt-2 min-h-11" onClick={() => setBillingRetry((value) => value + 1)}>Try again</button>
          </div>
        )}
        {message && (view !== "settings" || !settingsReady) && (
          <div className="billing-message" role="status">{message}</div>
        )}
        {view === "checkout" && (
          <>
            {!settings ? (
              <section className="billing-empty">
                <b>Complete GST billing setup first</b>
                <span>
                  {worker ? "Ask the business owner to complete billing setup before you create a bill."
                    : "Add seller details, GSTIN, state, invoice prefix, and loyalty earning rate."}
                </span>
                {!worker && <WorkspaceButton onClick={() => setView("settings")}>
                  Open settings
                </WorkspaceButton>}
              </section>
            ) : lastInvoice ? (
              <section className="billing-success">
                <span>{lastInvoice.payLater && !lastInvoice.payLaterPaidAt ? "Invoice created · Pay Later" : "Invoice completed"}</span>
                <strong>{lastInvoice.invoiceNumber}</strong>
                <b>{formatInr(lastInvoice.totalPaise)}</b>
                {Boolean(completedTotals?.couponDiscountPaise) &&
                  <small>Coupon discount · −{formatInr(completedTotals?.couponDiscountPaise ?? 0)}</small>}
                {outstandingAmount(lastInvoice) > 0 && <small>Pay Later · {formatInr(outstandingAmount(lastInvoice))} due</small>}
                <small>
                  {lastInvoice.pointsAwarded} loyalty points awarded
                </small>
                <div>
                  {thermalReceiptFormats.map(({ id, label }) => (
                    <WorkspaceButton key={id} secondary={id !== 80} onClick={() => printReceipt(id)}>
                      Print · {label}
                    </WorkspaceButton>
                  ))}
                  <WorkspaceButton
                    secondary
                    onClick={() => {
                      if (!completedTotals) return
                      trackPrint("invoice.pdf", lastInvoice.id)
                      downloadInvoicePdf({
                        invoice: lastInvoice,
                        settings,
                        totals: completedTotals,
                        payments: completedPayments,
                      })
                    }}
                  >
                    Download PDF
                  </WorkspaceButton>
                  <WorkspaceButton secondary onClick={resetSale}>
                    New sale
                  </WorkspaceButton>
                </div>
              </section>
            ) : (
              <div className="billing-checkout-grid">
                <section className="billing-panel">
                  <div className="billing-section-head">
                    <div>
                      <span>Catalog</span>
                      <b>Add products and services</b>
                    </div>
                    <input
                      className="field"
                      value={catalogQuery}
                      onChange={(event) => setCatalogQuery(event.target.value)}
                      placeholder="Search item, SKU, barcode"
                    />
                  </div>
                  <div className="billing-scan-row">
                    <input
                      value={barcodeScan}
                      onChange={(event) => setBarcodeScan(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") addByBarcode(barcodeScan)
                      }}
                      placeholder="Scan barcode or enter code"
                      autoComplete="off"
                    />
                    <WorkspaceButton
                      secondary
                      onClick={() => addByBarcode(barcodeScan)}
                    >
                      Add barcode
                    </WorkspaceButton>
                    <WorkspaceButton
                      secondary
                      onClick={() => setShowBarcodeScanner(true)}
                    >
                      Camera scan
                    </WorkspaceButton>
                  </div>
                  {catalogQuery.trim() ? (
                    <div className="billing-product-grid">
                      {catalog
                        .filter(
                          (item) =>
                            item.active &&
                            `${item.name} ${item.brand} ${item.design} ${item.size} ${item.category} ${item.sku} ${item.barcode} ${item.hsnSac}`
                              .toLowerCase()
                              .includes(catalogQuery.trim().toLowerCase()),
                        )
                        .map((item) => (
                          <button
                            key={item.id}
                            className="billing-product"
                            onClick={() =>
                              setCart((lines) => [
                                ...lines,
                                toCartLine(
                                  item,
                                  returnMode ? "return" : "purchase",
                                ),
                              ])
                            }
                          >
                            <b>{item.name}</b>
                            <span>
                              {item.brand || item.category || item.hsnSac} · GST{" "}
                              {item.gstRateBps / 100}% ·{" "}
                              {item.stockQuantity == null
                                ? "Stock not tracked"
                                : `${item.stockQuantity} in stock`}
                              {item.discountType !== "none"
                                ? ` · ${
                                    item.discountType === "percent"
                                      ? `${item.discountValue}%`
                                      : formatInr(item.discountValue)
                                  } off`
                                : ""}
                            </span>
                            <strong>{formatInr(item.pricePaise)}</strong>
                          </button>
                        ))}
                      {catalog.filter(
                        (item) =>
                          item.active &&
                          `${item.name} ${item.brand} ${item.design} ${item.size} ${item.category} ${item.sku} ${item.barcode} ${item.hsnSac}`
                            .toLowerCase()
                            .includes(catalogQuery.trim().toLowerCase()),
                      ).length === 0 && (
                        <div className="billing-search-empty">
                          No catalog item matches “{catalogQuery.trim()}”.
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="billing-search-empty">
                      Search by product name, brand, design, size, category,
                      SKU, barcode, or HSN/SAC to show catalog items.
                    </div>
                  )}
                  <div className="billing-custom-item">
                    <b>One-off custom item</b>
                    <input
                      value={customName}
                      onChange={(event) => setCustomName(event.target.value)}
                      placeholder="Item name"
                    />
                    <input
                      value={customHsn}
                      onChange={(event) => setCustomHsn(event.target.value)}
                      placeholder="HSN/SAC"
                    />
                    <input
                      type="number"
                      min="0"
                      value={customPrice}
                      onChange={(event) => setCustomPrice(event.target.value)}
                      placeholder="Price ₹"
                    />
                    <select
                      value={customGstRate}
                      onChange={(event) =>
                        setCustomGstRate(
                          Number(event.target.value) as GstRateBps,
                        )
                      }
                    >
                      {[0, 500, 1200, 1800, 2800].map((rate) => (
                        <option key={rate} value={rate}>
                          GST {rate / 100}%
                        </option>
                      ))}
                    </select>
                    <WorkspaceButton secondary onClick={addCustomItem}>
                      Add custom
                    </WorkspaceButton>
                  </div>
                  <div className="billing-customer-search">
                    {customer && (
                      <div className="billing-selected-customer">
                        <i aria-hidden="true">
                          {customer.name.trim().charAt(0).toUpperCase() || "C"}
                        </i>
                        <div>
                          <small>
                            {customerSelectionSource === "added"
                              ? "Added customer"
                              : "Selected customer"}
                          </small>
                          <b>{customer.name}</b>
                          <span>
                            {customer.maskedPhone} · {customer.points} current
                            points
                          </span>
                          <em>
                            This bill will add {projectedPoints} loyalty points
                          </em>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const removedName = customer.name
                            setCustomer(null)
                            setCustomerSelectionSource(null)
                            setCustomerQuery("")
                            setCustomers([])
                            setMessage(
                              `${removedName} removed from the current bill.`,
                            )
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    )}
                    {!customer && (
                      <>
                        <input
                          className="field"
                          value={customerQuery}
                          onChange={(event) =>
                            setCustomerQuery(event.target.value)
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter") searchCustomers()
                          }}
                          placeholder="Optional loyalty customer"
                        />
                        <WorkspaceButton secondary onClick={searchCustomers}>
                          {busy ? <InlineLoading label="Searching" /> : "Search"}
                        </WorkspaceButton>
                        <WorkspaceButton
                          secondary
                          onClick={() => setShowAddCustomer((shown) => !shown)}
                        >
                          + Add customer
                        </WorkspaceButton>
                        {showAddCustomer && (
                          <form
                            className="billing-add-customer"
                            onSubmit={addCheckoutCustomer}
                          >
                            <b>Add loyalty customer</b>
                            <input
                              className="field"
                              required
                              value={newCustomerName}
                              onChange={(event) =>
                                setNewCustomerName(event.target.value)
                              }
                              placeholder="Customer name"
                            />
                            <div className="billing-phone-field">
                              <select
                                aria-label="Customer country calling code"
                                value={newCustomerCountry}
                                onChange={(event) =>
                                  setNewCustomerCountry(event.target.value)
                                }
                              >
                                {countryCallingCodes.map((option) => (
                                  <option
                                    key={`${option.country}-${option.dial}`}
                                    value={option.country}
                                  >
                                    {option.country} ({option.dial})
                                  </option>
                                ))}
                              </select>
                              <span>
                                {countryCallingCodes.find(
                                  (option) =>
                                    option.country === newCustomerCountry,
                                )?.dial ?? ""}
                              </span>
                              <input
                                required
                                type="tel"
                                inputMode="tel"
                                value={newCustomerLocalPhone}
                                onChange={(event) =>
                                  setNewCustomerLocalPhone(
                                    event.target.value.replace(
                                      /[^\d\s()-]/g,
                                      "",
                                    ),
                                  )
                                }
                                placeholder="Phone number"
                              />
                            </div>
                            <WorkspaceButton type="submit" disabled={busy}>
                              {busy ? "Adding…" : "Add and select"}
                            </WorkspaceButton>
                          </form>
                        )}
                        {customers.map((item) => (
                          <button
                            className="billing-customer-result"
                            key={item.id}
                            onClick={() => {
                              setCustomer(item)
                              setCustomerSelectionSource("selected")
                              setCustomers([])
                              setCustomerQuery("")
                              setShowAddCustomer(false)
                              setMessage(
                                `${item.name} selected for the current bill.`,
                              )
                            }}
                          >
                            <b>{item.name}</b>
                            <span>
                              {item.maskedPhone} · {item.points} points
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                </section>
                <section className="billing-panel billing-cart">
                  <div className="billing-section-head">
                    <div>
                      <span>Current bill</span>
                      <b>{cart.length} line items</b>
                    </div>
                    <WorkspaceButton
                      secondary
                      active={returnMode}
                      onClick={() => setReturnMode((active) => !active)}
                    >
                      {returnMode ? "Return mode on" : "Return Products"}
                    </WorkspaceButton>
                    <select
                      className="field"
                      value={placeOfSupply}
                      onChange={(event) => setPlaceOfSupply(event.target.value)}
                    >
                      <option value={settings.stateCode}>
                        Local supply · {settings.stateName}
                      </option>
                      <option value="29">Interstate · Karnataka</option>
                      <option value="33">Interstate · Tamil Nadu</option>
                      <option value="32">Interstate · Kerala</option>
                      <option value="27">Interstate · Maharashtra</option>
                    </select>
                  </div>
                  <div className="billing-cart-lines">
                    {cart.length === 0 ? (
                      <div className="billing-empty compact">
                        Add an item to begin billing.
                      </div>
                    ) : (
                      cart.map((line) => (
                        <div className="billing-cart-line" key={line.id}>
                          <div>
                            <b>{line.name}</b>
                            <span>
                              {line.lineType === "return"
                                ? "Return · amount deducted"
                                : "Purchase"}{" "}
                              ·{" "}
                              GST {line.gstRateBps / 100}% ·{" "}
                              {line.priceIncludesTax
                                ? "inclusive"
                                : "exclusive"}
                              {line.automaticDiscountType
                                ? ` · automatic ${
                                    line.automaticDiscountType === "percent"
                                      ? `${line.automaticDiscountValue}%`
                                      : formatInr(
                                          line.automaticDiscountValue ?? 0,
                                        )
                                  } discount`
                                : ""}
                            </span>
                          </div>
                          <input
                            type="number"
                            min="0.001"
                            step="0.001"
                            value={line.quantity}
                            onChange={(event) =>
                              updateLine(line.id, {
                                quantity: Number(event.target.value),
                                lineDiscountPaise: automaticDiscountPaise(
                                  line,
                                  Number(event.target.value),
                                ),
                              })
                            }
                          />
                          <div className="min-w-0 gap-1">
                            <p className="m-0 text-sm leading-snug">
                              {line.itemType === "product" ? "MRP" : "Unit price"}{" "}
                              <b className="wrap-anywhere tabular-nums">{formatInr(line.unitPricePaise)}</b>
                            </p>
                            <input
                              className="min-h-11"
                              type="number"
                              min="0"
                              aria-label={`Discount for ${line.name} in rupees`}
                              placeholder="Discount ₹"
                              disabled={line.lineType === "return"}
                              value={line.lineDiscountPaise / 100 || ""}
                              onChange={(event) =>
                                updateLine(line.id, {
                                  lineDiscountPaise: rupeesToPaise(
                                    event.target.value,
                                  ),
                                  automaticDiscountType: undefined,
                                  automaticDiscountValue: undefined,
                                })
                              }
                            />
                          </div>
                          <button
                            onClick={() =>
                              setCart((items) =>
                                items.filter((item) => item.id !== line.id),
                              )
                            }
                          >
                            Remove
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                  <div className="billing-cart-discounts">
                    <label className="billing-discount">
                      Cash discount
                      <input
                        type="number"
                        min="0"
                        value={cartDiscount}
                        onChange={(event) =>
                          setCartDiscount(event.target.value)
                        }
                        placeholder="₹0"
                      />
                    </label>
                    <label className="billing-discount">
                      Discount percentage
                      <input
                        type="number"
                        min="0"
                        max="100"
                        step="0.01"
                        value={cartDiscountPercent}
                        onChange={(event) =>
                          setCartDiscountPercent(event.target.value)
                        }
                        placeholder="0%"
                      />
                    </label>
                    {percentageDiscountPaise > 0 && (
                      <small>
                        Percentage discount automatically applied:{" "}
                        <b>{formatInr(percentageDiscountPaise)}</b>
                      </small>
                    )}
                  </div>
                  <div className="grid gap-2 py-3 text-sm">
                    <label className="billing-discount">
                      Reward claim code
                      <input className="min-h-11 uppercase focus-visible:outline-2 focus-visible:outline-offset-2"
                        value={rewardCode} maxLength={8} autoComplete="off"
                        onChange={(event) => setRewardCode(event.target.value)} placeholder="8-character code" />
                    </label>
                    <WorkspaceButton secondary disabled={busy || !rewardCode.trim()} onClick={verifyRewardCode}>Verify code</WorkspaceButton>
                    {appliedCoupon && <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{couponDiscountPaise > 0 ? "Coupon applied. It will be marked used only when the bill is saved." : "Coupon inactive. Select the matching customer and add eligible sale items without returns, or remove the coupon."}</span>
                      <WorkspaceButton secondary disabled={busy} onClick={() => { setAppliedCoupon(null); setRewardCodeMessage("Coupon removed without redeeming it.") }}>Remove coupon</WorkspaceButton>
                    </div>}
                    <p aria-live="polite">{rewardCodeMessage}</p>
                  </div>
                  <div className="billing-totals">
                    <span>
                      Normal purchase MRP{" "}
                      <b>{formatInr(totals.purchaseSubtotalPaise)}</b>
                    </span>
                    <span>
                      Return amount{" "}
                      <b>-{formatInr(totals.returnSubtotalPaise)}</b>
                    </span>
                    {totals.lineDiscountPaise > 0 && (
                      <span>
                        Item discount{" "}
                        <b>-{formatInr(totals.lineDiscountPaise)}</b>
                      </span>
                    )}
                    {manualTotals.cartDiscountPaise > 0 && (
                      <span>
                        Bill discount{" "}
                        <b>-{formatInr(manualTotals.cartDiscountPaise)}</b>
                      </span>
                    )}
                    {couponDiscountPaise > 0 && <span>Coupon discount <b>-{formatInr(couponDiscountPaise)}</b></span>}
                    <span>
                      Taxable <b>{formatInr(totals.taxablePaise)}</b>
                    </span>
                    {totals.cgstPaise !== 0 && (
                      <span>
                        CGST <b>{formatInr(totals.cgstPaise)}</b>
                      </span>
                    )}
                    {totals.sgstPaise !== 0 && (
                      <span>
                        SGST <b>{formatInr(totals.sgstPaise)}</b>
                      </span>
                    )}
                    {totals.igstPaise !== 0 && (
                      <span>
                        IGST <b>{formatInr(totals.igstPaise)}</b>
                      </span>
                    )}
                    <strong>
                      Net total <b>{formatInr(totals.totalPaise)}</b>
                    </strong>
                  </div>
                  <fieldset className="my-3 grid gap-2 rounded-xl border border-current/15 p-3">
                    <legend className="px-1 text-sm font-semibold">Print estimate</legend>
                    <p className="text-sm">Show the customer the total before taking payment.</p>
                    <div className="flex flex-wrap gap-2">
                      {thermalReceiptFormats.map(({ id, label }) => (
                        <WorkspaceButton key={id} secondary disabled={busy || !totals.lines.length} onClick={() => printEstimate(id)}>
                          Print estimate · {label}
                        </WorkspaceButton>
                      ))}
                    </div>
                  </fieldset>
                  {(totals.totalPaise !== 0 || payLater) && (
                    <div className="billing-payments">
                      <div className="billing-section-head">
                        <b>
                          {totals.totalPaise < 0
                            ? "Refund method"
                            : "Payments"}
                        </b>
                        <button onClick={addPayment} disabled={busy}>+ Split payment</button>
                      </div>
                      {payLater && <p className="mb-2 text-sm" role="status">
                        {!canPayLater ? "Pay Later requires a positive sale without returns." : remainingPaise <= 0
                          ? "Reduce the upfront payment to leave a balance, or switch off Pay Later."
                          : `${formatInr(paymentTotal)} paid now · ${formatInr(remainingPaise)} due later. Loyalty points are recorded for the full sale.`}
                      </p>}
                      {payments.map((payment, index) => (
                        <div className="billing-payment-row" key={payment.id}>
                          <select
                            aria-label={`Payment method ${index + 1}`}
                            value={deferredRowId === payment.id ? "pay_later" : payment.mode}
                            onChange={(event) => {
                              if (event.target.value === "pay_later") { setDeferredRowId(payment.id); return }
                              if (deferredRowId === payment.id) setDeferredRowId(null)
                              const mode = event.target.value as BillingPayment["mode"]
                              setPayments((items) =>
                                items.map((item) =>
                                  item.id === payment.id
                                    ? {
                                        ...item,
                                        mode,
                                      }
                                    : item,
                                ),
                              )
                            }}
                          >
                            <option value="cash">Cash</option>
                            <option value="upi">UPI</option>
                            <option value="card">Card</option>
                            {(deferredRowId === payment.id || (canPayLater && !payLater)) && <option value="pay_later">Pay Later</option>}
                          </select>
                          {deferredRowId === payment.id ? (
                            <input aria-label="Balance to pay later" readOnly value={formatInr(canPayLater ? Math.max(0, remainingPaise) : 0)} />
                          ) : <>
                          <input
                            aria-label={`Payment ${index + 1} amount`}
                            type="number"
                            min="0"
                            step="0.01"
                            value={payment.amountPaise / 100 || ""}
                            onChange={(event) =>
                              setPayments((items) =>
                                items.map((item) =>
                                  item.id === payment.id
                                    ? {
                                        ...item,
                                        amountPaise: rupeesToPaise(
                                          event.target.value,
                                        ),
                                      }
                                    : item,
                                ),
                              )
                            }
                            placeholder="Amount ₹"
                          />
                          <input
                            aria-label={`Payment ${index + 1} reference`}
                            value={payment.reference ?? ""}
                            onChange={(event) =>
                              setPayments((items) =>
                                items.map((item) =>
                                  item.id === payment.id
                                    ? {
                                        ...item,
                                        reference: event.target.value,
                                      }
                                    : item,
                                ),
                              )
                            }
                            placeholder="Reference"
                          />
                          </>}
                        </div>
                      ))}
                    </div>
                  )}
                  <WorkspaceButton
                    disabled={
                      busy ||
                      !cart.length ||
                      Boolean(appliedCoupon && !couponDiscountPaise) ||
                      (payLater ? !canPayLater || remainingPaise <= 0 : totals.totalPaise !== 0 &&
                        paymentTotal !== Math.abs(totals.totalPaise))
                    }
                    onClick={finalizeInvoice}
                  >
                    {busy
                      ? "Finalizing…"
                      : payLater
                        ? canPayLater && remainingPaise > 0 ? `Create bill · ${formatInr(remainingPaise)} due later` : "Check payment amounts"
                      : totals.totalPaise === 0
                        ? "Create zero-value bill"
                        : paymentTotal !== Math.abs(totals.totalPaise)
                        ? `Allocate ${formatInr(Math.abs(totals.totalPaise) - paymentTotal)}`
                        : totals.totalPaise < 0
                          ? `Refund ${formatInr(Math.abs(totals.totalPaise))}`
                          : `Pay ${formatInr(totals.totalPaise)}`}
                  </WorkspaceButton>
                </section>
              </div>
            )}
          </>
        )}
        {view === "catalog" && (
          <div
            className={`billing-management-grid ${
              showCatalogEditor ? "" : "catalog-list-only"
            }`}
          >
            <section className="billing-panel">
              <div className="billing-section-head flex-wrap">
                <div>
                  <span>Products and services</span>
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1" role="status">
                    <b>{filteredCatalog.length} of {catalog.length} catalog items</b>
                    <b className="whitespace-nowrap">
                      <i className="mr-2 not-italic" aria-hidden="true">·</i>
                      {hasCatalogFilters ? "Total stock after filter" : "Total stock"}: {filteredStockTotal}
                    </b>
                  </div>
                </div>
                <div className="billing-catalog-actions">
                  {!worker && <>
                  <WorkspaceButton
                    secondary
                    onClick={downloadCatalogImportTemplate}
                  >
                    Excel template
                  </WorkspaceButton>
                  <WorkspaceButton
                    secondary
                    onClick={() => catalogImportInput.current?.click()}
                  >
                    Import Excel
                  </WorkspaceButton>
                  <WorkspaceButton
                    secondary
                    disabled={catalogExporting}
                    onClick={exportCatalogItems}
                  >
                    {catalogExporting ? "Exporting..." : "Export items"}
                  </WorkspaceButton>
                  <details className="billing-excel-edit-menu">
                    <summary className="btn btn-secondary">
                      Edit with Excel
                    </summary>
                    <div>
                      <button
                        type="button"
                        disabled={catalogExporting}
                        onClick={downloadCatalogEditExcel}
                      >
                        <b>Download Excel</b>
                        <span>Get all items ready for editing</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => catalogEditInput.current?.click()}
                      >
                        <b>Import edited Excel</b>
                        <span>Apply bulk changes to existing items</span>
                      </button>
                    </div>
                  </details>
                  </>}
                  <button
                    className="billing-delete-catalog-trigger"
                    type="button"
                    disabled={catalog.length === 0 || catalogDeleting}
                    onClick={() => {
                      setCatalogDeletePin("")
                      setShowDeleteCatalog((visible) => !visible)
                    }}
                  >
                    Delete stock list
                  </button>
                  {!worker && <>
                  <div className="grid gap-2">
                    <WorkspaceButton
                      onClick={() => {
                        cancelCatalogImport()
                        setCatalogRepeatMode(null)
                        setCatalogDraft(emptyCatalogItem(merchant.id))
                        setShowCatalogEditor(true)
                      }}
                    >
                      + Add item
                    </WorkspaceButton>
                    <WorkspaceButton
                      secondary
                      disabled={!catalogRepeatTemplate || !settingsReady || busy || showCatalogEditor}
                      onClick={() => {
                        if (!catalogRepeatTemplate || !settingsReady || busy || showCatalogEditor) return
                        cancelCatalogImport()
                        const { draft, clearedOptions } = buildCatalogRepeatDraft(
                          emptyCatalogItem(merchant.id),
                          catalogRepeatTemplate,
                          settingsDraft,
                        )
                        setCatalogDraft(draft)
                        setCatalogRepeatMode({ businessId: merchant.id, clearedOptions })
                        setShowCatalogEditor(true)
                      }}
                    >
                      Repeat last item
                    </WorkspaceButton>
                    {catalogRepeatTemplate === null && (
                      <p className="max-w-44 text-sm">Add an item first to use Repeat last item.</p>
                    )}
                  </div>
                  <input
                    ref={catalogImportInput}
                    className="billing-file-input"
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    onChange={(event) =>
                      void selectCatalogImportFile(event, "create")
                    }
                  />
                  <input
                    ref={catalogEditInput}
                    className="billing-file-input"
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    onChange={(event) =>
                      void selectCatalogImportFile(event, "edit")
                    }
                  />
                  </>}
                </div>
              </div>
              {showDeleteCatalog && (
                <form
                  className="billing-delete-catalog-panel"
                  onSubmit={deleteEntireCatalog}
                >
                  <div>
                    <b>Delete the entire catalog stock list</b>
                    <span>
                      This permanently deletes products and services only.
                      Invoices, customers, billing settings, and all other
                      business data stay unchanged.
                    </span>
                  </div>
                  <label>
                    Deletion password
                    <input
                      className="field"
                      required
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={6}
                      value={catalogDeletePin}
                      onChange={(event) =>
                        setCatalogDeletePin(
                          event.target.value.replace(/\D/g, "").slice(0, 6),
                        )
                      }
                      placeholder="Enter 6-digit password"
                    />
                  </label>
                  <div>
                    <WorkspaceButton
                      secondary
                      disabled={catalogDeleting}
                      onClick={() => {
                        setCatalogDeletePin("")
                        setShowDeleteCatalog(false)
                      }}
                    >
                      Cancel
                    </WorkspaceButton>
                    <button
                      className="billing-confirm-catalog-delete"
                      disabled={
                        catalogDeleting || catalogDeletePin.length !== 6
                      }
                      type="submit"
                    >
                      {catalogDeleting ? "Deleting…" : "Delete all stock items"}
                    </button>
                  </div>
                </form>
              )}
              {!worker && catalogImportFileName && (
                <section className="billing-import-preview">
                  <div>
                    <span>
                      {catalogImportMode === "edit"
                        ? "Bulk edits ready"
                        : "Excel import ready"}
                    </span>
                    <b>{catalogImportFileName}</b>
                    <small>
                      {catalogImportRows.length} valid product
                      {catalogImportRows.length === 1 ? "" : "s"}
                      {catalogImportErrors.length > 0
                        ? ` · ${catalogImportErrors.length} row${
                            catalogImportErrors.length === 1 ? "" : "s"
                          } already marked for the error Excel`
                        : ""}
                    </small>
                    {catalogImportProgress && (
                      <small
                        className="billing-import-progress"
                        aria-live="polite"
                      >
                        {catalogImportProgress}
                      </small>
                    )}
                  </div>
                  {catalogImportRows.length > 0 && (
                    <ul>
                      {catalogImportRows.slice(0, 5).map((row) => (
                        <li key={row.sourceRow}>
                          <span>{row.item.name}</span>
                          {row.stockAddedDate && <small>Stock added {row.stockAddedDate}</small>}
                          <b>{formatInr(row.item.pricePaise)}</b>
                        </li>
                      ))}
                      {catalogImportRows.length > 5 && (
                        <li>
                          <span>
                            +{catalogImportRows.length - 5} more products
                          </span>
                        </li>
                      )}
                    </ul>
                  )}
                  <div className="billing-import-actions">
                    <WorkspaceButton
                      secondary
                      disabled={busy}
                      onClick={cancelCatalogImport}
                    >
                      Cancel
                    </WorkspaceButton>
                    <WorkspaceButton
                      disabled={busy}
                      onClick={importCatalogWorkbook}
                    >
                      {busy
                        ? catalogImportProgress || "Importing…"
                        : catalogImportRows.length > 0
                          ? `${
                              catalogImportMode === "edit" ? "Update" : "Import"
                            } ${catalogImportRows.length} products`
                          : "Download error Excel"}
                    </WorkspaceButton>
                  </div>
                </section>
              )}
              <div className="billing-catalog-filters">
                <input
                  className="field"
                  value={catalogListQuery}
                  onChange={(event) => setCatalogListQuery(event.target.value)}
                  placeholder="Search catalog"
                />
                {([
                  ["Brand", "brand", "brands"],
                  ["Design", "design", "designs"],
                  ["Size", "size", "sizes"],
                  ["Category", "category", "categories"],
                ] as const).map(([label, field, group]) => (
                  <select
                    key={field}
                    className="field"
                    value={catalogFilters[field]}
                    onChange={(event) =>
                      setCatalogFilters({
                        ...catalogFilters,
                        [field]: event.target.value,
                      })
                    }
                  >
                    <option value="">All {label.toLowerCase()}s</option>
                    {Array.from(
                      new Set(
                        [
                          ...settingsDraft.catalogOptions[group],
                          ...catalog.map((item) => item[field]),
                        ].filter((option): option is string => Boolean(option)),
                      ),
                    ).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                ))}
                <select
                  className="field"
                  value={catalogFilters.stock}
                  onChange={(event) =>
                    setCatalogFilters({
                      ...catalogFilters,
                      stock: event.target.value,
                    })
                  }
                >
                  <option value="">All stock</option>
                  <option value="in">In stock</option>
                  <option value="out">Out of stock</option>
                  <option value="untracked">Stock not tracked</option>
                </select>
                {settingsDraft.catalogCustomFields.map((field) => {
                  const values = Array.from(
                    new Set(
                      [
                        ...(settingsDraft.catalogCustomOptions[field] ?? []),
                        ...catalog.map((item) => item.customValues?.[field]),
                      ].filter((value): value is string => Boolean(value)),
                    ),
                  )
                  return (
                    <select
                      className="field"
                      key={field}
                      value={catalogFilters.custom[field] ?? ""}
                      onChange={(event) =>
                        setCatalogFilters({
                          ...catalogFilters,
                          custom: {
                            ...catalogFilters.custom,
                            [field]: event.target.value,
                          },
                        })
                      }
                    >
                      <option value="">All {field}</option>
                      {values.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  )
                })}
                <button
                  type="button"
                  className="billing-clear-filters"
                  onClick={() => {
                    setCatalogListQuery("")
                    setCatalogFilters({
                      brand: "",
                      design: "",
                      size: "",
                      category: "",
                      stock: "",
                      custom: {},
                    })
                  }}
                >
                  Clear filters
                </button>
              </div>
              <div className="billing-list">
                {filteredCatalog.slice(0, 500).map((item) => (
                  <button
                    key={item.id}
                    onClick={() => {
                      setCatalogRepeatMode(null)
                      setCatalogDraft(normalizeCatalogItem(item))
                      setShowCatalogEditor(true)
                    }}
                  >
                    <span>
                      <b>{item.name}</b>
                      <small>
                        {[item.brand, item.design, item.size, item.category]
                          .filter(Boolean)
                          .join(" · ") || item.hsnSac}
                        {" · "}GST {item.gstRateBps / 100}% ·{" "}
                        {item.stockQuantity == null
                          ? "Stock not tracked"
                          : `${item.stockQuantity} stock`}
                        {" · "}
                        {item.active ? "Active" : "Inactive"}
                        {item.discountType !== "none"
                          ? ` · ${
                              item.discountType === "percent"
                                ? `${item.discountValue}% discount`
                                : `${formatInr(item.discountValue)} discount`
                            }`
                          : ""}
                      </small>
                    </span>
                    <strong>{formatInr(item.pricePaise)}</strong>
                  </button>
                ))}
                {filteredCatalog.length === 0 && (
                  <div className="billing-search-empty">
                    No catalog items match these filters.
                  </div>
                )}
                {filteredCatalog.length > 500 && (
                  <div className="billing-search-empty">
                    Showing the first 500 matching items. Search or filter to
                    find the remaining {filteredCatalog.length - 500}.
                  </div>
                )}
              </div>
            </section>
            {showCatalogEditor && (
              <form
                className="billing-panel billing-form"
                onSubmit={saveCatalogItem}
              >
                <div className="billing-section-head">
                  <b>{catalogDraft.id ? "Edit item" : "New item"}</b>
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogRepeatMode(null)
                      setCatalogDraft(emptyCatalogItem(merchant.id))
                      setShowCatalogEditor(false)
                    }}
                  >
                    Cancel
                  </button>
                </div>
                {repeatingCatalogItem && (
                  <p className="text-sm" role="status">
                    Details copied from the last item. Barcode and SKU are blank, and stock starts at 0.
                    {repeatingCatalogItem.clearedOptions && " Unavailable options were cleared."}
                  </p>
                )}
                <label>
                  Name
                  <input
                    className="field"
                    required
                    value={catalogDraft.name}
                    onChange={(event) =>
                      setCatalogDraft({
                        ...catalogDraft,
                        name: event.target.value,
                      })
                    }
                  />
                </label>
                {([
                  ["Brand", "brands", "brand"],
                  ["Design", "designs", "design"],
                  ["Size", "sizes", "size"],
                  ["Category", "categories", "category"],
                ] as const).map(([label, group, field]) => (
                  <div className="billing-option-picker" key={group}>
                    <span>{label}</span>
                    <div>
                      {settingsDraft.catalogOptions[group].length === 0 ? (
                        <small>
                          {worker ? `The owner hasn’t configured ${label.toLowerCase()} options.` : `Add ${label.toLowerCase()} options in Settings.`}
                        </small>
                      ) : (
                        settingsDraft.catalogOptions[group].map((option) => (
                          <button
                            type="button"
                            key={option}
                            className={
                              catalogDraft[field] === option ? "selected" : ""
                            }
                            onClick={() =>
                              setCatalogDraft({
                                ...catalogDraft,
                                [field]:
                                  catalogDraft[field] === option ? "" : option,
                              })
                            }
                          >
                            {option}
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                ))}
                <div className="billing-form-row">
                  <label>
                    Stock
                    <input
                      className="field"
                      type="number"
                      step="0.001"
                      value={catalogDraft.stockQuantity ?? ""}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          stockQuantity:
                            event.target.value === ""
                              ? null
                              : Number(event.target.value),
                        })
                      }
                      placeholder="Blank = not tracked"
                    />
                  </label>
                  <label>
                    Item type
                    <select
                      className="field"
                      value={catalogDraft.itemType}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          itemType: event.target.value as "product" | "service",
                        })
                      }
                    >
                      <option value="product">Product</option>
                      <option value="service">Service</option>
                    </select>
                  </label>
                </div>
                <div className="billing-form-row">
                  <label>
                    Automatic discount
                    <select
                      className="field"
                      value={catalogDraft.discountType}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          discountType: event.target
                            .value as CatalogItem["discountType"],
                          discountValue: 0,
                        })
                      }
                    >
                      <option value="none">No discount</option>
                      <option value="percent">Percentage discount</option>
                      <option value="fixed">Fixed discount per unit</option>
                    </select>
                  </label>
                  {catalogDraft.discountType !== "none" && (
                    <label>
                      {catalogDraft.discountType === "percent"
                        ? "Discount %"
                        : "Discount ₹ per unit"}
                      <input
                        className="field"
                        type="number"
                        min="0"
                        max={
                          catalogDraft.discountType === "percent"
                            ? "100"
                            : undefined
                        }
                        step={
                          catalogDraft.discountType === "percent" ? "0.01" : "1"
                        }
                        value={
                          catalogDraft.discountType === "fixed"
                            ? catalogDraft.discountValue / 100 || ""
                            : catalogDraft.discountValue || ""
                        }
                        onChange={(event) =>
                          setCatalogDraft({
                            ...catalogDraft,
                            discountValue:
                              catalogDraft.discountType === "fixed"
                                ? rupeesToPaise(event.target.value)
                                : Number(event.target.value),
                          })
                        }
                      />
                    </label>
                  )}
                </div>
                {settingsDraft.catalogCustomFields.length > 0 && (
                  <div className="billing-custom-fields-grid">
                    {settingsDraft.catalogCustomFields.map((field) => (
                      <div className="billing-option-picker" key={field}>
                        <span>{field}</span>
                        <div>
                          {(settingsDraft.catalogCustomOptions[field] ?? [])
                            .length === 0 ? (
                            <small>
                              {worker ? `The owner hasn’t configured ${field.toLowerCase()} options.` : `Add ${field.toLowerCase()} options in Settings.`}
                            </small>
                          ) : (
                            settingsDraft.catalogCustomOptions[field].map(
                              (option) => (
                                <button
                                  type="button"
                                  key={option}
                                  className={
                                    catalogDraft.customValues?.[field] ===
                                    option
                                      ? "selected"
                                      : ""
                                  }
                                  onClick={() =>
                                    setCatalogDraft({
                                      ...catalogDraft,
                                      customValues: {
                                        ...catalogDraft.customValues,
                                        [field]:
                                          catalogDraft.customValues?.[field] ===
                                          option
                                            ? ""
                                            : option,
                                      },
                                    })
                                  }
                                >
                                  {option}
                                </button>
                              ),
                            )
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                <div className="billing-form-row">
                  <label>
                    HSN/SAC
                    <input
                      className="field"
                      required
                      value={catalogDraft.hsnSac}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          hsnSac: event.target.value,
                        })
                      }
                    />
                  </label>
                  <label>
                    SKU
                    <input
                      className="field"
                      value={catalogDraft.sku}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          sku: event.target.value,
                        })
                      }
                    />
                  </label>
                </div>
                <label>
                  Barcode
                  <div className="billing-barcode-field">
                    <input
                      ref={catalogBarcodeInput}
                      className="field"
                      value={catalogDraft.barcode}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          barcode: event.target.value,
                        })
                      }
                      placeholder="Scan, enter, or generate"
                    />
                    <WorkspaceButton
                      secondary
                      onClick={() =>
                        setCatalogDraft({
                          ...catalogDraft,
                          barcode: generateEan13(merchant.id),
                        })
                      }
                    >
                      Generate
                    </WorkspaceButton>
                    <WorkspaceButton
                      secondary
                      disabled={!catalogDraft.barcode}
                      onClick={printCatalogBarcode}
                    >
                      Print
                    </WorkspaceButton>
                  </div>
                </label>
                {catalogDraft.barcode && (
                  <div className="billing-barcode-card">
                    <BarcodeGraphic value={catalogDraft.barcode} />
                  </div>
                )}
                <div className="billing-form-row">
                  <label>
                    Price ₹
                    <input
                      className="field"
                      required
                      type="number"
                      min="0"
                      value={catalogDraft.pricePaise / 100 || ""}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          pricePaise: rupeesToPaise(event.target.value),
                        })
                      }
                    />
                  </label>
                  <label>
                    Cost price ₹ <small>(optional, for stock accounts)</small>
                    <input
                      className="field"
                      type="number"
                      min="0"
                      value={
                        catalogDraft.costPricePaise == null
                          ? ""
                          : catalogDraft.costPricePaise / 100
                      }
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          costPricePaise: event.target.value
                            ? rupeesToPaise(event.target.value)
                            : null,
                        })
                      }
                    />
                  </label>
                  <label>
                    GST
                    <select
                      className="field"
                      value={catalogDraft.gstRateBps}
                      onChange={(event) =>
                        setCatalogDraft({
                          ...catalogDraft,
                          gstRateBps: Number(event.target.value) as GstRateBps,
                        })
                      }
                    >
                      {[0, 500, 1200, 1800, 2800].map((rate) => (
                        <option key={rate} value={rate}>
                          {rate / 100}%
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="billing-check">
                  <input
                    type="checkbox"
                    checked={catalogDraft.priceIncludesTax}
                    onChange={(event) =>
                      setCatalogDraft({
                        ...catalogDraft,
                        priceIncludesTax: event.target.checked,
                      })
                    }
                  />
                  Price includes GST
                </label>
                <label className="billing-check">
                  <input
                    type="checkbox"
                    checked={catalogDraft.active}
                    onChange={(event) =>
                      setCatalogDraft({
                        ...catalogDraft,
                        active: event.target.checked,
                      })
                    }
                  />
                  Active item
                </label>
                <WorkspaceButton type="submit" disabled={busy}>
                  Save catalog item
                </WorkspaceButton>
              </form>
            )}
          </div>
        )}
        {view === "sales" && (
          <div className="billing-sales-workspace">
            <nav aria-label="Sales views" className="mb-3 flex flex-wrap gap-2">
              <WorkspaceButton secondary active={salesView === "overview"} onClick={() => setSalesView("overview")}>Sales overview</WorkspaceButton>
              <WorkspaceButton secondary active={salesView === "payments"} onClick={() => setSalesView("payments")}>Payment totals</WorkspaceButton>
              <WorkspaceButton secondary active={showPayLater} onClick={() => setSalesView("payLater")}>Pay Later bills</WorkspaceButton>
            </nav>
            {showPayLater ? <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Pay Later bills · all dates</span>
                  <b>{outstandingBills ? `${formatInr(outstandingBills.reduce((total, invoice) => total + outstandingAmount(invoice), 0))} outstanding · ${outstandingBills.length} bills` : "Outstanding balances"}</b>
                </div>
                <WorkspaceButton secondary onClick={() => setOutstandingRefresh((current) => current + 1)}>Refresh</WorkspaceButton>
              </div>
              {worker && <p className="my-2 text-sm">Only the business owner can record a payment.</p>}
              {outstandingError ? <p role="alert" className="billing-search-empty">{outstandingError}</p> : !outstandingBills ? <p role="status" className="billing-search-empty">Loading Pay Later bills…</p> : outstandingBills.length === 0 ? <p className="billing-search-empty">No outstanding Pay Later bills.</p> : (
                <div className="billing-sales-list">
                  {outstandingBills.map((invoice) => <div className="billing-sales-row" key={invoice.id}>
                    <button className="min-h-11" onClick={() => openInvoice(invoice.id)}>
                      <span><b>{invoice.invoiceNumber}</b><small>{invoice.customerName || "Walk-in"} · {new Date(invoice.createdAt).toLocaleString("en-IN")}</small></span>
                      <em>Unpaid</em>
                      <strong>{formatInr(outstandingAmount(invoice))} due</strong>
                    </button>
                  </div>)}
                </div>
              )}
            </section> : <>
            <section className="billing-panel billing-sales-overview">
              <div className="billing-section-head">
                <div>
                  <span>{salesView === "payments" ? "Payment totals" : "Sales performance"}</span>
                  <b>
                    {salesRange === "custom" && customWindow ? customWindow.label :
                      salesRangeOptions.find(
                        (option) => option.value === salesRange,
                      )?.label
                    }
                  </b>
                </div>
                <WorkspaceButton secondary disabled={!periodSales} onClick={refreshSales}>
                  Refresh
                </WorkspaceButton>
              </div>
              <div className="billing-sales-ranges" aria-label="Sales period">
                {salesRangeOptions.map((option) => (
                  <WorkspaceButton
                    key={option.value}
                    secondary
                    active={salesRange === option.value}
                    onClick={() => {
                      if (salesRange === option.value) return
                      setPeriodSales(null)
                      setSalesRange(option.value)
                    }}
                  >
                    {option.label}
                  </WorkspaceButton>
                ))}
              </div>
              {salesRange === "custom" && <form className="my-4 flex flex-wrap items-end gap-3" onSubmit={(event) => {
                event.preventDefault()
                const next = salesDateWindow(salesFrom, salesThrough)
                if (!next) { setDateError("Enter a valid start and end date in order."); return }
                setDateError("")
                setPeriodSales(null)
                setCustomWindow(next)
              }}>
                <label className="grid gap-1 text-sm font-semibold">From
                  <input type="date" className="field min-h-11" required max={salesThrough || undefined} value={salesFrom} onChange={(event) => { setSalesFrom(event.target.value); setDateError("") }} />
                </label>
                <label className="grid gap-1 text-sm font-semibold">Through
                  <input type="date" className="field min-h-11" required min={salesFrom || undefined} value={salesThrough} onChange={(event) => { setSalesThrough(event.target.value); setDateError("") }} />
                </label>
                <WorkspaceButton type="submit">Apply dates</WorkspaceButton>
                {dateError && <p className="w-full text-sm" role="alert">{dateError}</p>}
              </form>}
              {!periodSales || periodSales.error ? (
                <p className="billing-search-empty" role={periodSales?.error ? "alert" : "status"}>{periodSales?.error ?? (salesRange === "custom" && !customWindow ? "Choose a start and end date, then apply the range." : "Loading sales for this period…")}</p>
              ) : salesView === "payments" ? (
                periodSales.includesPayments ? <div className="grid gap-3">
                  <dl className="grid gap-2 sm:grid-cols-3" aria-label="Payments by method">
                    {salesPaymentMethods.map(({ mode, label }) => (
                      <div key={mode} className="min-w-0 rounded-xl border border-current/25 p-4">
                        <dt className="text-sm font-semibold">{label}</dt>
                        <dd className="mt-1 wrap-anywhere text-2xl font-extrabold tabular-nums">{formatInr(salesReport.paymentTotals[mode])}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="text-sm">Recorded payments are grouped by bill date, before refunds. Return bills and unpaid balances aren’t included.</p>
                </div> : <p className="billing-search-empty" role="alert">Payment totals require the latest Perklyn server.</p>
              ) : <>
              <div className="billing-sales-metrics">
                <div>
                  <span>Total sales</span>
                  <strong>{formatInr(salesReport.totalPaise)}</strong>
                </div>
                <div>
                  <span>Invoices</span>
                  <strong>{salesReport.invoices.length}</strong>
                </div>
                <div>
                  <span>Average sale</span>
                  <strong>{formatInr(salesReport.averagePaise)}</strong>
                </div>
              </div>
              <SalesLineChart buckets={salesReport.buckets} />
              </>}
            </section>
            {salesView === "overview" && periodSales && !periodSales.error && <>
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Returns</span>
                  <b>{salesReport.returns.length} return bills in this period</b>
                </div>
                <strong>{formatInr(salesReport.returnPaise)}</strong>
              </div>
              <div className="billing-sales-list">
                {salesReport.returns.map((invoice) => (
                  <div className="billing-sales-row" key={invoice.id}>
                    <button onClick={() => openInvoice(invoice.id)}>
                      <span>
                        <b>{invoice.invoiceNumber}</b>
                        <small>
                          {invoice.customerName || "Walk-in"} ·{" "}
                          {new Date(invoice.createdAt).toLocaleString("en-IN")}
                        </small>
                      </span>
                      <em>return</em>
                      <strong>
                        {formatInr(Math.abs(invoice.totalPaise))}
                      </strong>
                    </button>
                  </div>
                ))}
                {salesReport.returns.length === 0 && (
                  <div className="billing-search-empty">
                    No returns were recorded in this period.
                  </div>
                )}
              </div>
            </section>
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Sales history</span>
                  <b>{salesReport.invoices.length} invoices in this period</b>
                </div>
              </div>
              <div className="billing-sales-list">
                {salesReport.invoices.map((invoice) => (
                  <div className="billing-sales-row" key={invoice.id}>
                    <button onClick={() => openInvoice(invoice.id)}>
                      <span>
                        <b>{invoice.invoiceNumber}</b>
                        <small>
                          {invoice.customerName || "Walk-in"} ·{" "}
                          {new Date(invoice.createdAt).toLocaleString("en-IN")}
                        </small>
                      </span>
                      <em>{outstandingAmount(invoice) > 0 ? `${formatInr(outstandingAmount(invoice))} due` : invoice.status.replace("_", " ")}</em>
                      <strong>{formatInr(invoice.totalPaise)}</strong>
                    </button>
                    <div className="billing-invoice-row-actions">
                      <button
                        className="billing-edit-invoice"
                        disabled={
                          invoice.status !== "paid" ||
                          invoice.payLater ||
                          invoice.returnSubtotalPaise > 0 ||
                          busy
                        }
                        onClick={() => openInvoice(invoice.id, true)}
                      >
                        Edit
                      </button>
                      <button
                        className="billing-delete-invoice"
                        disabled={invoice.status !== "paid" || invoice.payLater || busy}
                        onClick={() =>
                          deleteInvoice(invoice.id, invoice.invoiceNumber)
                        }
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
                {salesReport.invoices.length === 0 && (
                  <div className="billing-search-empty">
                    No sales were recorded in this period.
                  </div>
                )}
              </div>
            </section>
            </>}
            </>}
          </div>
        )}
        {selectedSale && settings && (
          <div
            className="billing-detail-backdrop"
            onMouseDown={closeInvoice}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="billing-invoice-title"
              className={`billing-detail ${
                editingInvoice ? "billing-detail-editing" : ""
              }`}
              onMouseDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key === "Escape") { event.preventDefault(); closeInvoice(); return }
                if (event.key !== "Tab") return
                const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]"))
                  .filter((control) => control.getClientRects().length > 0)
                const first = controls[0]
                const last = controls[controls.length - 1]
                if (event.shiftKey && (document.activeElement === first || document.activeElement === invoiceHeading.current)) {
                  event.preventDefault()
                  last?.focus()
                } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault()
                  first?.focus()
                }
              }}
            >
              <div className="billing-section-head">
                <div>
                  <span>Tax invoice</span>
                  <b ref={invoiceHeading} id="billing-invoice-title" tabIndex={-1}>{selectedSale.invoice.invoice_number}</b>
                </div>
                <button className="min-h-11 focus-visible:outline-2" disabled={busy} onClick={closeInvoice}>Close</button>
              </div>
              <div className="billing-invoice-meta">
                <span>
                  Customer
                  <b>{selectedSale.invoice.customer_name || "Walk-in"}</b>
                </span>
                <span>
                  Status
                  <b>{historicalOutstanding(selectedSale.invoice) > 0 ? "Pay Later · Balance due" : selectedSale.invoice.status.replace("_", " ")}</b>
                  {selectedSale.invoice.pay_later_paid_at && <small>Payment recorded {new Date(selectedSale.invoice.pay_later_paid_at).toLocaleString("en-IN")}</small>}
                </span>
                <span>
                  Total
                  <b>{formatInr(editingInvoice ? invoiceEditTotals.totalPaise : selectedSale.invoice.total_paise)}</b>
                </span>
                <span>
                  Loyalty
                  <b>
                    {selectedSale.invoice.points_awarded} awarded ·{" "}
                    {selectedSale.invoice.points_reversed} reversed
                  </b>
                </span>
              </div>
              {editingInvoice ? (
                <>
                  {selectedSale.invoice.customer_phone && (
                    <p className="text-sm">Editing this bill won’t add or deduct loyalty points.</p>
                  )}
                  <div className="grid gap-4 rounded-xl border border-current/15 p-4">
                    <form className="grid gap-2" onSubmit={(event) => {
                      event.preventDefault()
                      addInvoiceBarcode(invoiceBarcode)
                    }}>
                      <label className="grid gap-1 text-sm font-semibold">
                        Scan barcode
                        <input ref={invoiceBarcodeField} className="field min-h-11 w-full" value={invoiceBarcode} onChange={(event) => setInvoiceBarcode(event.target.value)}
                          autoComplete="off" spellCheck={false} aria-describedby="invoice-barcode-help" placeholder="Scan or type a barcode"
                          disabled={busy || invoiceEditLines.length >= 100} />
                      </label>
                      <p id="invoice-barcode-help" className="text-sm">Use a barcode scanner in this field, or type the code and press Enter.</p>
                      <div className="flex flex-wrap gap-2">
                        <WorkspaceButton secondary type="submit" disabled={busy || !invoiceBarcode.trim() || invoiceEditLines.length >= 100}>Add by barcode</WorkspaceButton>
                        <WorkspaceButton secondary active={invoiceCameraOpen} disabled={busy || invoiceEditLines.length >= 100} onClick={() => {
                          setInvoiceBarcodeStatus(null)
                          setInvoiceCameraOpen(!invoiceCameraOpen)
                          if (invoiceCameraOpen) invoiceBarcodeField.current?.focus()
                        }}>{invoiceCameraOpen ? "Stop camera" : "Scan with camera"}</WorkspaceButton>
                      </div>
                      {invoiceCameraOpen && <div className="grid gap-2">
                        <video ref={invoiceCameraVideo} autoPlay muted playsInline className="aspect-video max-h-64 w-full rounded-xl bg-black object-contain" aria-label="Barcode camera preview" />
                        <p className="text-sm">Hold the barcode in front of the camera.</p>
                      </div>}
                      {invoiceBarcodeStatus && <p className="text-sm font-semibold" role={invoiceBarcodeStatus.error ? "alert" : "status"}>{invoiceBarcodeStatus.text}</p>}
                    </form>
                    <div className="flex flex-wrap items-end gap-2">
                    <label className="grid min-w-0 flex-1 gap-1 text-sm font-semibold">
                      Add an item to this bill
                      <select
                        className="field min-h-11 w-full"
                        value={invoiceCatalogItem}
                        onChange={(event) => setInvoiceCatalogItem(event.target.value)}
                      >
                        <option value="">Choose an item from the catalog</option>
                        {catalog
                          .filter((item) => item.active)
                          .map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name} · {formatInr(item.pricePaise)}
                            </option>
                          ))}
                      </select>
                    </label>
                    <WorkspaceButton secondary disabled={!invoiceCatalogItem || busy || invoiceEditLines.length >= 100} onClick={() => addInvoiceCatalogItem(invoiceCatalogItem)}>
                      Add item
                    </WorkspaceButton>
                    {invoiceEditLines.length >= 100 && <p className="w-full text-sm">This bill has reached the 100-item limit.</p>}
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                    <label className="grid gap-1 text-sm font-semibold">
                      Discount type
                      <select className="field min-h-11" value={invoiceDiscountMode} onChange={(event) => {
                        const mode = event.target.value === "percent" ? "percent" : "amount"
                        setInvoiceEditDiscount(mode === "percent" ? "" : String(invoiceEditTotals.cartDiscountPaise / 100 || ""))
                        setInvoiceDiscountMode(mode)
                        setInvoiceEditError("")
                      }}>
                        <option value="amount">Fixed amount (₹)</option>
                        <option value="percent">Percentage (%)</option>
                      </select>
                    </label>
                    <label className="grid gap-1 text-sm font-semibold">
                      {invoiceDiscountMode === "percent" ? "Bill discount (%)" : "Bill discount (₹)"}
                      <input
                        className="field min-h-11"
                        type="number"
                        min="0"
                        max={invoiceDiscountMode === "percent" ? 100 : undefined}
                        step="0.01"
                        value={invoiceEditDiscount}
                        onChange={(event) => {
                          setInvoiceEditDiscount(event.target.value)
                          setInvoiceEditError("")
                        }}
                      />
                    </label>
                    </div>
                  </div>
                  <div className="billing-detail-lines billing-edit-lines">
                    {invoiceEditLines.map((line, index) => (
                      <div key={line.id}>
                        <span>
                          <b>{line.name}</b>
                          <small>
                            {line.hsnSac} · GST {line.gstRateBps / 100}% ·{" "}
                            {line.priceIncludesTax
                              ? "tax inclusive"
                              : "tax exclusive"}
                          </small>
                        </span>
                        <div className="billing-invoice-edit-fields">
                          <label>
                            Quantity
                            <input
                              type="number"
                              min="0.001"
                              step="0.001"
                              value={line.quantity}
                              onChange={(event) => {
                                const quantity = Number(event.target.value)
                                setInvoiceEditLines((lines) =>
                                  lines.map((item, lineIndex) =>
                                    lineIndex === index
                                      ? {
                                          ...item,
                                          quantity,
                                          lineDiscountPaise:
                                            item.automaticDiscountType
                                              ? automaticDiscountPaise(
                                                  item,
                                                  quantity,
                                                )
                                              : item.lineDiscountPaise,
                                        }
                                      : item,
                                  ),
                                )
                              }}
                            />
                          </label>
                          <label>
                            Unit price ₹
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={line.unitPricePaise / 100 || ""}
                              onChange={(event) =>
                                setInvoiceEditLines((lines) =>
                                  lines.map((item, lineIndex) =>
                                    lineIndex === index
                                      ? {
                                          ...item,
                                          unitPricePaise: rupeesToPaise(
                                            event.target.value,
                                          ),
                                          automaticDiscountType: undefined,
                                          automaticDiscountValue: undefined,
                                        }
                                      : item,
                                  ),
                                )
                              }
                            />
                          </label>
                          <label>
                            Line amount ₹
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={
                                (line.unitPricePaise * line.quantity) / 100 ||
                                ""
                              }
                              onChange={(event) => {
                                const amountPaise = rupeesToPaise(
                                  event.target.value,
                                )
                                setInvoiceEditLines((lines) =>
                                  lines.map((item, lineIndex) =>
                                    lineIndex === index
                                      ? {
                                          ...item,
                                          unitPricePaise:
                                            item.quantity > 0
                                              ? Math.round(
                                                  amountPaise / item.quantity,
                                                )
                                              : 0,
                                          automaticDiscountType: undefined,
                                          automaticDiscountValue: undefined,
                                        }
                                      : item,
                                  ),
                                )
                              }}
                            />
                          </label>
                          <label>
                            Item discount ₹
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={line.lineDiscountPaise / 100 || ""}
                              onChange={(event) =>
                                setInvoiceEditLines((lines) =>
                                  lines.map((item, lineIndex) =>
                                    lineIndex === index
                                      ? {
                                          ...item,
                                          lineDiscountPaise: rupeesToPaise(
                                            event.target.value,
                                          ),
                                          automaticDiscountType: undefined,
                                          automaticDiscountValue: undefined,
                                        }
                                      : item,
                                  ),
                                )
                              }
                            />
                          </label>
                          <button
                            type="button"
                            className="billing-remove-invoice-line"
                            disabled={invoiceEditLines.length === 1}
                            onClick={() =>
                              setInvoiceEditLines((lines) =>
                                lines.filter(
                                  (_, lineIndex) => lineIndex !== index,
                                ),
                              )
                            }
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="billing-detail-lines">
                  {selectedSale.items.map((item: any) => (
                    <div key={item.id}>
                      <span>
                        <b>{item.name}</b>
                        <small>
                          {item.line_type === "return"
                            ? "Return · "
                            : "Purchase · "}
                          {item.hsn_sac} · {item.quantity} {item.unit} · GST{" "}
                          {item.gst_rate_bps / 100}%
                        </small>
                      </span>
                      <strong>{formatInr(item.total_paise)}</strong>
                    </div>
                  ))}
                </div>
              )}
              <div className="billing-totals">
                <span>
                  Normal purchase MRP{" "}
                  <b>
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.purchaseSubtotalPaise
                        : Number(
                            selectedSale.invoice.purchase_subtotal_paise ??
                              selectedSale.invoice.subtotal_paise,
                          ),
                    )}
                  </b>
                </span>
                <span>
                  Return amount{" "}
                  <b>
                    -
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.returnSubtotalPaise
                        : Number(
                            selectedSale.invoice.return_subtotal_paise ?? 0,
                          ),
                    )}
                  </b>
                </span>
                {editingInvoice && (
                  <>
                    {invoiceEditTotals.lineDiscountPaise > 0 && (
                      <span>
                        Item discount{" "}
                        <b>-{formatInr(invoiceEditTotals.lineDiscountPaise)}</b>
                      </span>
                    )}
                    {invoiceEditTotals.cartDiscountPaise > 0 && (
                      <span>
                        Bill discount{" "}
                        <b>-{formatInr(invoiceEditTotals.cartDiscountPaise)}</b>
                      </span>
                    )}
                  </>
                )}
                {!editingInvoice && Number(selectedSale.invoice.coupon_discount_paise) > 0 && <>
                  {Number(selectedSale.invoice.cart_discount_paise) > Number(selectedSale.invoice.coupon_discount_paise) && (
                    <span>Bill discount <b>-{formatInr(Number(selectedSale.invoice.cart_discount_paise) - Number(selectedSale.invoice.coupon_discount_paise))}</b></span>
                  )}
                  <span>Coupon discount <b>-{formatInr(Number(selectedSale.invoice.coupon_discount_paise))}</b></span>
                </>}
                <span>
                  Taxable
                  <b>
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.taxablePaise
                        : selectedSale.invoice.taxable_paise,
                    )}
                  </b>
                </span>
                <span>
                  CGST{" "}
                  <b>
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.cgstPaise
                        : selectedSale.invoice.cgst_paise,
                    )}
                  </b>
                </span>
                <span>
                  SGST{" "}
                  <b>
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.sgstPaise
                        : selectedSale.invoice.sgst_paise,
                    )}
                  </b>
                </span>
                <span>
                  IGST{" "}
                  <b>
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.igstPaise
                        : selectedSale.invoice.igst_paise,
                    )}
                  </b>
                </span>
                <strong>
                  Net total{" "}
                  <b>
                    {formatInr(
                      editingInvoice
                        ? invoiceEditTotals.totalPaise
                        : selectedSale.invoice.total_paise,
                    )}
                  </b>
                </strong>
              </div>
              {selectedSale.creditNotes.length > 0 && (
                <div className="billing-credit-list">
                  <b>Credit notes</b>
                  {selectedSale.creditNotes.map((note: any) => (
                    <span key={note.id}>
                      {note.credit_note_number} · {formatInr(note.total_paise)}
                    </span>
                  ))}
                </div>
              )}
              {editingInvoice && <p className="my-3 text-sm">Saving updates the original bill and its recorded payment amount. It does not charge or refund the customer.</p>}
              {invoiceEditError && editingInvoice && <p className="my-2 text-sm font-semibold" role="alert">{invoiceEditError}</p>}
              {!editingInvoice && !selectedSale.invoice.pay_later && selectedSale.payments.length !== 1 && <p className="my-2 text-sm">Only bills with one recorded payment can be edited here.</p>}
              {selectedSale.invoice.pay_later && !selectedSale.invoice.pay_later_paid_at && <section className="my-3 grid gap-3 rounded-xl border border-current/20 p-3" aria-label="Pay Later balance">
                <b>Amount due: {formatInr(historicalOutstanding(selectedSale.invoice))}</b>
                <p className="text-sm">Paid so far: {formatInr(Number(selectedSale.invoice.total_paise) - historicalOutstanding(selectedSale.invoice))}</p>
                {worker ? <p className="text-sm">Only the business owner can mark this bill paid.</p> : <>
                  <label className="grid max-w-xs gap-1 text-sm">
                    Payment received via
                    <select className="field min-h-11" value={settlementMode} disabled={busy} onChange={(event) => setSettlementMode(event.target.value as BillingPayment["mode"])}>
                      <option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option>
                    </select>
                  </label>
                  <div><WorkspaceButton disabled={busy} onClick={settlePayLater}>{busy ? "Recording payment…" : "Mark paid"}</WorkspaceButton></div>
                  <p className="text-sm">Record the remaining balance after receiving it. This does not charge the customer or award points again.</p>
                  {settlementError && <p className="text-sm font-semibold" role="alert">{settlementError}</p>}
                </>}
              </section>}
              <div className="billing-detail-actions">
                {editingInvoice ? (
                  <>
                    <WorkspaceButton
                      secondary
                      disabled={busy}
                      onClick={() => { resetInvoiceScanner(); setEditingInvoice(false) }}
                    >
                      Cancel
                    </WorkspaceButton>
                    <WorkspaceButton disabled={busy} onClick={() => void saveInvoiceEdits()}>
                      {busy ? <InlineLoading label="Saving bill" /> : "Save and close bill"}
                    </WorkspaceButton>
                    {thermalReceiptFormats.map(({ id, label }) => (
                      <WorkspaceButton key={id} secondary disabled={busy} onClick={() => void saveInvoiceEdits(id)}>
                        Save &amp; print · {label}
                      </WorkspaceButton>
                    ))}
                  </>
                ) : (
                  <WorkspaceButton
                    secondary
                    disabled={
                      selectedSale.invoice.status !== "paid" ||
                      selectedSale.invoice.pay_later || Boolean(selectedSale.invoice.coupon_discount_paise) ||
                      Number(selectedSale.invoice.return_subtotal_paise) > 0 ||
                      selectedSale.payments.length !== 1 ||
                      selectedSale.creditNotes.length > 0
                    }
                    onClick={beginInvoiceEditing}
                  >
                    Edit invoice
                  </WorkspaceButton>
                )}
                {!editingInvoice && thermalReceiptFormats.map(({ id, label }) => (
                  <WorkspaceButton key={id} secondary disabled={busy} onClick={() => printSaleReceipt(selectedSale, id)}>
                    Print · {label}
                  </WorkspaceButton>
                ))}
                <WorkspaceButton
                  secondary
                  disabled={editingInvoice}
                  onClick={() => {
                    const invoice = selectedSale.invoice
                    trackPrint("invoice.pdf", invoice.id)
                    downloadInvoicePdf({
                      invoice: {
                        id: invoice.id,
                        invoiceNumber: invoice.invoice_number,
                        status: invoice.status,
                        payLater: invoice.pay_later,
                        payLaterPaidAt: invoice.pay_later_paid_at,
                        amountDuePaise: historicalOutstanding(invoice),
                        customerName: invoice.customer_name,
                        customerPhone: invoice.customer_phone,
                        totalPaise: Number(invoice.total_paise),
                        purchaseSubtotalPaise: Number(
                          invoice.purchase_subtotal_paise ??
                            invoice.subtotal_paise,
                        ),
                        returnSubtotalPaise: Number(
                          invoice.return_subtotal_paise ?? 0,
                        ),
                        transactionType:
                          invoice.transaction_type === "return"
                            ? "return"
                            : "sale",
                        pointsAwarded: Number(invoice.points_awarded),
                        pointsReversed: Number(invoice.points_reversed),
                        createdAt: invoice.created_at,
                      },
                      settings,
                      totals: historicalInvoiceTotals(selectedSale),
                      payments: historicalInvoicePayments(selectedSale),
                    })
                  }}
                >
                  Download PDF
                </WorkspaceButton>
                {selectedSale.invoice.status !== "refunded" &&
                  (!selectedSale.invoice.pay_later || selectedSale.invoice.pay_later_paid_at) &&
                  Number(selectedSale.invoice.return_subtotal_paise) === 0 && (
                  <WorkspaceButton disabled={busy} onClick={refundInvoice}>
                    Create full credit note
                  </WorkspaceButton>
                )}
              </div>
            </section>
          </div>
        )}
        {showBarcodeScanner && (
          <div
            className="billing-detail-backdrop"
            onMouseDown={() => setShowBarcodeScanner(false)}
          >
            <section
              className="billing-scanner"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <div className="billing-section-head">
                <div>
                  <span>Camera scanner</span>
                  <b>Point the camera at a product barcode</b>
                </div>
                <button onClick={() => setShowBarcodeScanner(false)}>
                  Close
                </button>
              </div>
              <video ref={scannerVideo} muted playsInline />
              <small>
                Camera access is used only while this scanner is open.
              </small>
            </section>
          </div>
        )}
        {!worker && view === "report" && (
          <div className="billing-report-workspace">
            <section className="billing-panel billing-report">
              <div className="billing-section-head">
                <div>
                  <span>Reports</span>
                  <b>Choose a report</b>
                </div>
              </div>
              <div className="billing-report-options">
                <WorkspaceButton
                  secondary
                  active={reportView === "stock"}
                  onClick={() => setReportView("stock")}
                >
                  Stock
                </WorkspaceButton>
                <WorkspaceButton
                  secondary
                  active={reportView === "sold"}
                  onClick={() => setReportView("sold")}
                >
                  Sold
                </WorkspaceButton>
                {movementViews.map((bucket) => (
                  <WorkspaceButton key={bucket} secondary active={reportView === bucket}
                    onClick={() => setReportView(bucket)}>
                    {movementReportLabels[bucket]}
                  </WorkspaceButton>
                ))}
              </div>
            </section>
            {reportView !== "stock" && reportView !== "sold" && (
              <StockMovementReport key={merchant.id} businessId={merchant.id} bucket={reportView}
                request={apiRequest} catalog={catalog} settings={settings ?? settingsDraft} />
            )}
            {reportView === "stock" && (
              <section className="billing-panel">
                <div className="billing-section-head">
                  <div>
                    <span>Stock report</span>
                    <b>{stockReportItems.length} products</b>
                  </div>
                </div>
                <div className="billing-report-unit-totals">
                  <div>
                    <span>Total stock units</span>
                    <strong>{formatUnits(stockReportTotals.all)}</strong>
                    <small>Before filters</small>
                  </div>
                  <div>
                    <span>Matching stock units</span>
                    <strong>{formatUnits(stockReportTotals.filtered)}</strong>
                    <small>After filters</small>
                  </div>
                </div>
                <div className="billing-catalog-filters">
                  <input
                    className="field"
                    value={stockReportQuery}
                    onChange={(event) =>
                      setStockReportQuery(event.target.value)
                    }
                    placeholder="Search stock"
                  />
                  {([
                    ["Brand", "brand", "brands"],
                    ["Design", "design", "designs"],
                    ["Size", "size", "sizes"],
                    ["Category", "category", "categories"],
                  ] as const).map(([label, field, group]) => (
                    <select
                      key={field}
                      className="field"
                      value={stockReportFilters[field]}
                      onChange={(event) =>
                        setStockReportFilters({
                          ...stockReportFilters,
                          [field]: event.target.value,
                        })
                      }
                    >
                      <option value="">All {label.toLowerCase()}s</option>
                      {Array.from(
                        new Set(
                          [
                            ...settingsDraft.catalogOptions[group],
                            ...catalog.map((item) => item[field]),
                          ].filter((option): option is string =>
                            Boolean(option),
                          ),
                        ),
                      ).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  ))}
                  <select
                    className="field"
                    value={stockReportFilters.stock}
                    onChange={(event) =>
                      setStockReportFilters({
                        ...stockReportFilters,
                        stock: event.target.value,
                      })
                    }
                  >
                    <option value="">All stock</option>
                    <option value="in">In stock</option>
                    <option value="out">Out of stock</option>
                    <option value="untracked">Stock not tracked</option>
                  </select>
                  {settingsDraft.catalogCustomFields.map((field) => {
                    const values = Array.from(
                      new Set(
                        [
                          ...(settingsDraft.catalogCustomOptions[field] ?? []),
                          ...catalog.map((item) => item.customValues?.[field]),
                        ].filter((value): value is string => Boolean(value)),
                      ),
                    )
                    return (
                      <select
                        className="field"
                        key={field}
                        value={stockReportFilters.custom[field] ?? ""}
                        onChange={(event) =>
                          setStockReportFilters({
                            ...stockReportFilters,
                            custom: {
                              ...stockReportFilters.custom,
                              [field]: event.target.value,
                            },
                          })
                        }
                      >
                        <option value="">All {field}</option>
                        {values.map((value) => (
                          <option key={value} value={value}>
                            {value}
                          </option>
                        ))}
                      </select>
                    )
                  })}
                  <button
                    type="button"
                    className="billing-clear-filters"
                    onClick={() => {
                      setStockReportQuery("")
                      setStockReportFilters({
                        brand: "",
                        design: "",
                        size: "",
                        category: "",
                        stock: "",
                        custom: {},
                      })
                    }}
                  >
                    Clear filters
                  </button>
                </div>
                <div className="billing-list billing-stock-report-list">
                  {stockReportItems.map((item) => (
                    <div key={item.id}>
                      <span>
                        <b>{item.name}</b>
                        <small>
                          {[item.brand, item.design, item.size, item.category]
                            .filter(Boolean)
                            .join(" · ") || item.hsnSac}
                        </small>
                      </span>
                      <strong>
                        {item.stockQuantity == null
                          ? "Not tracked"
                          : `${item.stockQuantity} ${item.unit}`}
                      </strong>
                    </div>
                  ))}
                  {stockReportItems.length === 0 && (
                    <div className="billing-search-empty">
                      No stock items match these filters.
                    </div>
                  )}
                </div>
              </section>
            )}
            {reportView === "sold" && (
              <section className="billing-panel">
                <div className="billing-section-head">
                  <div>
                    <span>Sold items report</span>
                    <b>{filteredSoldReportItems.length} sold products</b>
                  </div>
                  <WorkspaceButton secondary onClick={loadSoldReport}>
                    Refresh
                  </WorkspaceButton>
                </div>
                <div className="billing-report-unit-totals">
                  <div>
                    <span>Period units sold</span>
                    <strong>{formatUnits(soldReportTotals.all)}</strong>
                    <small>
                      {appliedSoldReportFrom || appliedSoldReportTo
                        ? `${appliedSoldReportFrom || "Beginning"} to ${appliedSoldReportTo || "Today"}`
                        : "All time"}
                    </small>
                  </div>
                  <div>
                    <span>Matching units sold</span>
                    <strong>{formatUnits(soldReportTotals.filtered)}</strong>
                    <small>After filters</small>
                  </div>
                </div>
                <div
                  className="billing-report-period"
                  aria-label="Sold report period"
                >
                  <label>
                    <span>From date</span>
                    <input
                      className="field"
                      type="date"
                      value={soldReportFrom}
                      max={
                        soldReportTo || new Date().toISOString().slice(0, 10)
                      }
                      onChange={(event) =>
                        setSoldReportFrom(event.target.value)
                      }
                    />
                  </label>
                  <label>
                    <span>To date</span>
                    <input
                      className="field"
                      type="date"
                      value={soldReportTo}
                      min={soldReportFrom || undefined}
                      max={new Date().toISOString().slice(0, 10)}
                      onChange={(event) => setSoldReportTo(event.target.value)}
                    />
                  </label>
                  <WorkspaceButton secondary onClick={applySoldReportPeriod}>
                    Apply period
                  </WorkspaceButton>
                </div>
                <div className="billing-catalog-filters">
                  <input
                    className="field"
                    value={soldReportQuery}
                    onChange={(event) => setSoldReportQuery(event.target.value)}
                    placeholder="Search sold items"
                  />
                  {([
                    ["Brand", "brand", "brands"],
                    ["Design", "design", "designs"],
                    ["Size", "size", "sizes"],
                    ["Category", "category", "categories"],
                  ] as const).map(([label, field, group]) => (
                    <select
                      key={field}
                      className="field"
                      value={soldReportFilters[field]}
                      onChange={(event) =>
                        setSoldReportFilters({
                          ...soldReportFilters,
                          [field]: event.target.value,
                        })
                      }
                    >
                      <option value="">All {label.toLowerCase()}s</option>
                      {Array.from(
                        new Set(
                          [
                            ...settingsDraft.catalogOptions[group],
                            ...soldReportItems.map((item) => item[field]),
                          ].filter((option): option is string =>
                            Boolean(option),
                          ),
                        ),
                      ).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  ))}
                  {settingsDraft.catalogCustomFields.map((field) => {
                    const values = Array.from(
                      new Set(
                        [
                          ...(settingsDraft.catalogCustomOptions[field] ?? []),
                          ...soldReportItems.map(
                            (item) => item.customValues?.[field],
                          ),
                        ].filter((value): value is string => Boolean(value)),
                      ),
                    )
                    return (
                      <select
                        className="field"
                        key={field}
                        value={soldReportFilters.custom[field] ?? ""}
                        onChange={(event) =>
                          setSoldReportFilters({
                            ...soldReportFilters,
                            custom: {
                              ...soldReportFilters.custom,
                              [field]: event.target.value,
                            },
                          })
                        }
                      >
                        <option value="">All {field}</option>
                        {values.map((value) => (
                          <option key={value} value={value}>
                            {value}
                          </option>
                        ))}
                      </select>
                    )
                  })}
                  <button
                    type="button"
                    className="billing-clear-filters"
                    onClick={() => {
                      setSoldReportQuery("")
                      setSoldReportFrom("")
                      setSoldReportTo("")
                      setSoldReportFilters({
                        brand: "",
                        design: "",
                        size: "",
                        category: "",
                        custom: {},
                      })
                      loadSoldReport("", "").catch((error) =>
                        setMessage(
                          error instanceof Error
                            ? error.message
                            : "Unable to load the sold items report.",
                        ),
                      )
                    }}
                  >
                    Clear filters
                  </button>
                </div>
                <div className="billing-list billing-stock-report-list billing-sold-report-list">
                  {filteredSoldReportItems.map((item) => (
                    <div key={item.id}>
                      <span>
                        <b>{item.name}</b>
                        <small>
                          {[item.brand, item.design, item.size, item.category]
                            .filter(Boolean)
                            .join(" · ") || item.hsnSac}
                        </small>
                      </span>
                      <strong>
                        <span>
                          {item.quantity} {item.unit} sold
                        </span>
                        <small>{formatInr(item.totalPaise)}</small>
                      </strong>
                    </div>
                  ))}
                  {filteredSoldReportItems.length === 0 && (
                    <div className="billing-search-empty">
                      No sold items match these filters.
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>
        )}
        {view === "settings" && !worker && <WorkerAccessSettings key={merchant.id} businessId={merchant.id} />}
        {!worker && view === "settings" && !settingsReady && initialBilling && (
          <div className="billing-message"><InlineLoading label="Loading billing settings" /></div>
        )}
        {!worker && view === "settings" && settingsReady && (
          <form
            className="billing-panel billing-settings"
            onSubmit={saveSettings}
          >
            <div className="billing-section-head">
              <div>
                <span>GST seller profile</span>
                <b>Billing settings</b>
              </div>
            </div>
            <div className="billing-form-row">
              <label>
                Legal business name
                <input
                  className="field"
                  required
                  value={settingsDraft.legalName}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      legalName: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                GSTIN (optional)
                <input
                  className="field"
                  maxLength={15}
                  value={settingsDraft.gstin ?? ""}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      gstin: event.target.value.toUpperCase(),
                    })
                  }
                />
              </label>
            </div>
            <label>
              Address
              <input
                className="field"
                required
                value={settingsDraft.addressLine1}
                onChange={(event) =>
                  setSettingsDraft({
                    ...settingsDraft,
                    addressLine1: event.target.value,
                  })
                }
              />
            </label>
            <div className="billing-form-row">
              <label>
                City
                <input
                  className="field"
                  required
                  value={settingsDraft.city}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      city: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                State
                <input
                  className="field"
                  required
                  value={settingsDraft.stateName}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      stateName: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                State code
                <input
                  className="field"
                  required
                  maxLength={2}
                  value={settingsDraft.stateCode}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      stateCode: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                PIN code
                <input
                  className="field"
                  required
                  maxLength={6}
                  value={settingsDraft.postalCode}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      postalCode: event.target.value,
                    })
                  }
                />
              </label>
            </div>
            <div className="billing-form-row">
              <label>
                Invoice prefix
                <input
                  className="field"
                  value={settingsDraft.invoicePrefix}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      invoicePrefix: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                Credit note prefix
                <input
                  className="field"
                  value={settingsDraft.creditNotePrefix}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      creditNotePrefix: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                Points per ₹
                <input
                  className="field"
                  type="number"
                  min="0"
                  max="1000"
                  step="0.0001"
                  value={settingsDraft.pointsPerRupee}
                  onChange={(event) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      pointsPerRupee: Number(event.target.value),
                    })
                  }
                />
              </label>
            </div>
            <label className="billing-receipt-footer-setting">
              Receipt footer paragraph (optional)
              <textarea
                className="field"
                rows={4}
                maxLength={500}
                value={settingsDraft.receiptFooter}
                onChange={(event) =>
                  setSettingsDraft({
                    ...settingsDraft,
                    receiptFooter: event.target.value,
                  })
                }
                placeholder="Example: Thank you for shopping with us. Exchange within 7 days with the original bill."
              />
              <small>
                Printed below “Thank you” · {settingsDraft.receiptFooter.length}
                /500 characters
              </small>
            </label>
            <fieldset className="grid gap-3 rounded-xl border border-current/20 p-4">
              <legend className="px-2 font-bold">Stock movement reports</legend>
              <p className="text-sm">
                Percentages use each batch’s starting stock. For example, a batch of 25 reaches a 60% Fast target when 15 units sell within the Fast days. After the Slow days, a batch with stock remaining qualifies if its net sold percentage is within the Slow range.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                {movementRuleFields.map(([label, field, min, max, step]) => (
                  <label key={field}>
                    {label}
                    <input className="field min-h-11" type="number" required min={min} max={max}
                      step={step} value={Number.isFinite(settingsDraft.stockMovementRules[field]) ? settingsDraft.stockMovementRules[field] : ""}
                      onChange={(event) => setSettingsDraft((current) => ({
                        ...current,
                        stockMovementRules: { ...current.stockMovementRules, [field]: event.target.valueAsNumber },
                      }))} />
                  </label>
                ))}
              </div>
            </fieldset>
            <section className="billing-barcode-settings">
              <div className="billing-barcode-settings-head">
                <div>
                  <b>Barcode sticker layout</b>
                  <span>
                    Choose the product details to print and size the sheet for
                    your label roll.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    updateBarcodeLabel({
                      ...defaultBarcodeLabelSettings,
                      businessName: settingsDraft.legalName || merchant.name,
                    })
                  }
                >
                  Reset to 10 × 2.5 cm
                </button>
              </div>
              <div className="billing-barcode-settings-layout">
                <div className="billing-barcode-preview-setting">
                  <small>Live label preview</small>
                  <div
                    className="billing-label-preview-sheet"
                    style={{
                      aspectRatio: `${barcodeLabelPreview.sheetWidthMm} / ${barcodeLabelPreview.sheetHeightMm}`,
                      gridTemplateColumns: `repeat(${barcodeLabelPreview.stickersPerSheet}, minmax(0, 1fr))`,
                    }}
                  >
                    {Array.from({
                      length: barcodeLabelPreview.stickersPerSheet,
                    }).map((_, index) => (
                      <div className="billing-label-preview [container-type:inline-size]" key={index}>
                        {barcodeLabelPreview.showBusinessName &&
                          barcodeLabelPreview.businessName && (
                            <strong>{barcodeLabelPreview.businessName}</strong>
                          )}
                        {barcodeLabelPreview.showName && <b>Sample product</b>}
                        <span className="billing-label-preview-bars" />
                        {barcodeLabelPreview.showBarcodeValue && (
                          <em>8901234567890</em>
                        )}
                        {barcodeLabelPreview.showPrice && (
                          <div
                            className="w-full shrink-0 wrap-anywhere leading-none font-extrabold"
                            style={{ fontSize: barcodeLabelPriceSize(barcodeLabelPreview.mrpSizePt) }}
                          >
                            MRP {formatInr(49900)}
                          </div>
                        )}
                        <small>
                          {[
                            barcodeLabelPreview.customText,
                            barcodeLabelPreview.showBrand
                              ? "Brand: Perklyn"
                              : "",
                            barcodeLabelPreview.showSize ? "Size: M" : "",
                            barcodeLabelPreview.showSku ? "SKU: SAMPLE-01" : "",
                            barcodeLabelPreview.showHsn ? "HSN: 6109" : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </div>
                    ))}
                  </div>
                  <span>
                    {barcodeLabelPreview.sheetWidthMm} ×{" "}
                    {barcodeLabelPreview.sheetHeightMm} mm sheet ·{" "}
                    {barcodeLabelPreview.stickersPerSheet} sticker
                    {barcodeLabelPreview.stickersPerSheet === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="billing-barcode-controls">
                  <div className="billing-barcode-size-grid">
                    {([
                      ["Sheet width", "sheetWidthMm", 30, 300, 1, "mm"],
                      ["Sheet height", "sheetHeightMm", 15, 100, 1, "mm"],
                      ["Stickers per sheet", "stickersPerSheet", 1, 6, 1, ""],
                      ["Inner padding", "paddingMm", 0, 10, "any", "mm"],
                      ["Barcode height", "barcodeHeightMm", 6, 80, "any", "mm"],
                      [
                        "Barcode thickness",
                        "barcodeModuleWidth",
                        0.8,
                        3,
                        0.1,
                        "",
                      ],
                      ["Text size", "textSizePt", 6, 16, 0.5, "pt"],
                      ["MRP size", "mrpSizePt", 6, 24, 0.5, "pt"],
                    ] as const).map(
                      ([label, field, min, max, step, suffix]) => (
                        <label key={field}>
                          {label}
                          <span>
                            <input
                              className="field"
                              type="number"
                              min={min}
                              max={max}
                              step={step}
                              value={settingsDraft.barcodeLabel[field]}
                              onChange={(event) =>
                                updateBarcodeLabel({
                                  [field]: Number(event.target.value),
                                })
                              }
                            />
                            {suffix && <small>{suffix}</small>}
                          </span>
                        </label>
                      ),
                    )}
                  </div>
                  <div className="billing-barcode-detail-toggles">
                    {([
                      ["Business name", "showBusinessName"],
                      ["Product name", "showName"],
                      ["Barcode number", "showBarcodeValue"],
                      ["MRP (catalog price)", "showPrice"],
                      ["SKU", "showSku"],
                      ["HSN/SAC", "showHsn"],
                      ["Brand", "showBrand"],
                      ["Size", "showSize"],
                    ] as const).map(([label, field]) => (
                      <label key={field}>
                        <input
                          type="checkbox"
                          checked={settingsDraft.barcodeLabel[field]}
                          onChange={(event) =>
                            updateBarcodeLabel({
                              [field]: event.target.checked,
                            })
                          }
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                  <label className="billing-barcode-custom-text">
                    Business name
                    <input
                      className="field"
                      maxLength={80}
                      value={settingsDraft.barcodeLabel.businessName}
                      onChange={(event) =>
                        updateBarcodeLabel({
                          businessName: event.target.value,
                        })
                      }
                      placeholder={settingsDraft.legalName || merchant.name}
                    />
                  </label>
                  <label className="billing-barcode-custom-text">
                    Custom label text
                    <input
                      className="field"
                      maxLength={80}
                      value={settingsDraft.barcodeLabel.customText}
                      onChange={(event) =>
                        updateBarcodeLabel({
                          customText: event.target.value,
                        })
                      }
                      placeholder="Example: Special price or store name"
                    />
                  </label>
                </div>
              </div>
            </section>
            <section className="billing-custom-settings">
              <div>
                <b>Catalog click options</b>
                <span>
                  Manage the values staff can select with one click when
                  creating or editing an item.
                </span>
              </div>
              <div className="billing-option-settings-grid">
                {([
                  ["Brands", "brands"],
                  ["Designs", "designs"],
                  ["Sizes", "sizes"],
                  ["Categories", "categories"],
                ] as const).map(([label, group]) => (
                  <div className="billing-option-setting" key={group}>
                    <b>{label}</b>
                    <div className="billing-custom-setting-entry">
                      <input
                        className="field"
                        type="text"
                        maxLength={80}
                        value={newCatalogOption[group] ?? ""}
                        onChange={(event) =>
                          setNewCatalogOption((options) => ({
                            ...options,
                            [group]: event.target.value,
                          }))
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault()
                            addCatalogOption(group)
                          }
                        }}
                        placeholder={`Add ${label.toLowerCase()}`}
                      />
                      <WorkspaceButton
                        secondary
                        onClick={() => addCatalogOption(group)}
                      >
                        Add
                      </WorkspaceButton>
                    </div>
                    <div className="billing-custom-setting-list">
                      {settingsDraft.catalogOptions[group].map((option) => (
                        <span key={option}>
                          {option}
                          <button
                            type="button"
                            onClick={() => removeCatalogOption(group, option)}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
            <section className="billing-custom-settings">
              <div>
                <b>Custom catalog options</b>
                <span>
                  Add your own reusable text fields for every catalog item.
                </span>
              </div>
              <div className="billing-custom-setting-entry">
                <input
                  className="field"
                  maxLength={40}
                  value={newCustomField}
                  onChange={(event) => setNewCustomField(event.target.value)}
                  placeholder="Example: Material, Collection, Color"
                />
                <WorkspaceButton secondary onClick={addCustomCatalogField}>
                  Add field
                </WorkspaceButton>
              </div>
              <div className="billing-custom-setting-list">
                {settingsDraft.catalogCustomFields.map((field) => (
                  <span key={field}>
                    {field}
                    <button
                      type="button"
                      onClick={() => {
                        const { [field]: _removed, ...remainingOptions } =
                          settingsDraft.catalogCustomOptions
                        setSettingsDraft({
                          ...settingsDraft,
                          catalogCustomFields:
                            settingsDraft.catalogCustomFields.filter(
                              (current) => current !== field,
                            ),
                          catalogCustomOptions: remainingOptions,
                        })
                      }}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="billing-option-settings-grid">
                {settingsDraft.catalogCustomFields.map((field) => (
                  <div className="billing-option-setting" key={field}>
                    <b>{field}</b>
                    <div className="billing-custom-setting-entry">
                      <input
                        className="field"
                        maxLength={80}
                        value={newCustomCatalogOption[field] ?? ""}
                        onChange={(event) =>
                          setNewCustomCatalogOption((options) => ({
                            ...options,
                            [field]: event.target.value,
                          }))
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault()
                            addCustomCatalogOption(field)
                          }
                        }}
                        placeholder={`Add ${field.toLowerCase()}`}
                      />
                      <WorkspaceButton
                        secondary
                        onClick={() => addCustomCatalogOption(field)}
                      >
                        Add
                      </WorkspaceButton>
                    </div>
                    <div className="billing-custom-setting-list">
                      {(settingsDraft.catalogCustomOptions[field] ?? []).map(
                        (option) => (
                          <span key={option}>
                            {option}
                            <button
                              type="button"
                              onClick={() =>
                                removeCustomCatalogOption(field, option)
                              }
                            >
                              ×
                            </button>
                          </span>
                        ),
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
            <WorkspaceButton type="submit" disabled={busy}>
              {busy ? <InlineLoading label="Saving billing settings" /> : "Save billing settings"}
            </WorkspaceButton>
            <div role="status">
              {message && <div className="billing-message">{message}</div>}
            </div>
          </form>
        )}
      </main>
    </div>
  )
}
