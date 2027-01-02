import { useEffect, useMemo, useState } from "react"
import type { apiRequest } from "../supabase"
import type { BillingSettings, CatalogItem } from "./types"
import type { StockMovementBatch } from "../../supabase/functions/server/stock_movement"
import type { StockMovementBucket } from "../../supabase/functions/server/stock_movement_rules"
import { InlineLoading } from "../loading/PerklynLoading"

export const movementReportLabels = {
  fast: "Fast-moving stock",
  slow: "Slow-moving stock",
  dead: "Dead stock",
} as const

const facetFields = [
  ["Brand", "brand", "brands"],
  ["Design", "design", "designs"],
  ["Size", "size", "sizes"],
  ["Category", "category", "categories"],
] as const
const emptyFilters = {
  query: "", brand: "", design: "", size: "", category: "", stock: "",
  custom: {} as Record<string, string>,
}
type ReportResult = {
  rows: (StockMovementBatch & { item: CatalogItem })[]
  count: number
  remaining: number
}
const units = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 })
const percent = new Intl.NumberFormat("en-IN", { style: "percent", maximumFractionDigits: 2 })
const date = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeZone: "UTC" })
const pageSize = 50
const unique = (values: (string | undefined)[]) => [...new Set(values.filter((value): value is string => Boolean(value)))]

export default function StockMovementReport({
  businessId, bucket, request, catalog, settings,
}: {
  businessId: number
  bucket: StockMovementBucket
  request: typeof apiRequest
  catalog: CatalogItem[]
  settings: BillingSettings
}) {
  const [filters, setFilters] = useState(emptyFilters)
  const filterKey = JSON.stringify(filters)
  const pageKey = `${businessId}:${bucket}:${filterKey}`
  const [page, setPage] = useState({ key: "", number: 0 })
  const offset = page.key === pageKey ? page.number * pageSize : 0
  const [retry, setRetry] = useState(0)
  const [response, setResponse] = useState<{ key: string; data?: ReportResult; error?: string } | null>(null)
  const params = useMemo(() => new URLSearchParams({
    ...filters, custom: JSON.stringify(filters.custom), businessId: String(businessId),
    bucket, offset: String(offset), limit: String(pageSize),
  }).toString(), [filters, businessId, bucket, offset])
  const requestKey = `${params}:${retry}`
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      request<ReportResult>(`/billing/reports/stock-movement?${params}`, { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setResponse({ key: requestKey, data }) })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) setResponse({
            key: requestKey,
            error: error instanceof Error ? error.message : "Unable to load the report.",
          })
        })
    }, 180)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [params, requestKey, request, catalog, settings.stockMovementRules])
  const current = response?.key === requestKey ? response : null
  const data = current?.data
  const rules = settings.stockMovementRules
  const description = bucket === "fast"
    ? `At least ${percent.format(rules.fastMinimumPercent / 100)} of the starting stock sold within ${rules.fastDays} days.`
    : bucket === "slow"
      ? `Stock remaining after ${rules.slowDays} days, with ${percent.format(rules.slowMinimumPercent / 100)}–${percent.format(rules.slowMaximumPercent / 100)} sold. Fast and Dead batches are excluded.`
      : `Stock remaining after ${rules.deadDays} days with no net sales.`
  return (
    <section className="billing-panel" aria-label={movementReportLabels[bucket]}>
      <div className="mb-4 grid gap-1">
        <h3 className="font-bold">{movementReportLabels[bucket]}</h3>
        <p className="text-sm">{description} Only dated stock entries are included.</p>
      </div>
      <div className="billing-catalog-filters">
        <input className="field min-h-11" aria-label="Search stock movement"
          placeholder="Search product, SKU or barcode" value={filters.query}
          onChange={(event) => setFilters({ ...filters, query: event.target.value })} />
        {facetFields.map(([label, field, group]) => (
          <select key={field} className="field min-h-11" aria-label={label} value={filters[field]}
            onChange={(event) => setFilters({ ...filters, [field]: event.target.value })}>
            <option value="">All {label.toLocaleLowerCase("en-IN")}s</option>
            {unique([...settings.catalogOptions[group], ...catalog.map((item) => item[field])])
              .map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        ))}
        <select className="field min-h-11" aria-label="Stock status" value={filters.stock}
          onChange={(event) => setFilters({ ...filters, stock: event.target.value })}>
          <option value="">All stock</option>
          <option value="in">In stock</option>
          <option value="out">Out of stock</option>
          <option value="untracked">Stock not tracked</option>
        </select>
        {settings.catalogCustomFields.map((field) => (
          <select key={field} className="field min-h-11" aria-label={field} value={filters.custom[field] ?? ""}
            onChange={(event) => setFilters({ ...filters, custom: { ...filters.custom, [field]: event.target.value } })}>
            <option value="">All {field}</option>
            {unique([...(settings.catalogCustomOptions[field] ?? []), ...catalog.map((item) => item.customValues[field])])
              .map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        ))}
        <button type="button" className="billing-clear-filters min-h-11" onClick={() => {
          setFilters(emptyFilters)
          setPage({ key: "", number: 0 })
        }}>Clear filters</button>
      </div>
      {!current && <InlineLoading label="Loading stock movement…" />}
      {current?.error && (
        <div className="grid justify-items-start gap-2" role="alert">
          <p>{current.error}</p>
          <button type="button" className="btn btn-secondary min-h-11" onClick={() => setRetry((value) => value + 1)}>Retry</button>
        </div>
      )}
      {data && (
        <>
          <p className="my-3 flex flex-wrap gap-x-3 text-sm font-semibold" role="status">
            <span>{units.format(data.count)} matching {data.count === 1 ? "batch" : "batches"}</span>
            <span>Filtered remaining stock: {units.format(data.remaining)}</span>
          </p>
          {data.count === 0 && <p className="billing-search-empty">No dated stock batches match this report and its filters.</p>}
          <ul className="grid gap-2">
            {data.rows.map((row) => (
              <li key={row.id} className="grid gap-3 rounded-xl border border-current/20 p-3 sm:flex sm:items-center sm:justify-between">
                <div className="min-w-0 wrap-anywhere">
                  <strong>{row.item.name}</strong>
                  <p className="text-sm">
                    {[row.item.brand, row.item.design, row.item.size, row.item.category, row.item.sku, row.item.barcode].filter(Boolean).join(" · ")}
                  </p>
                  <p className="text-sm">
                    Added {date.format(new Date(`${row.date}T00:00:00Z`))} · {row.source === "excel" ? "Excel" : "Manual"} · {row.age} days old
                  </p>
                </div>
                <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-1 text-sm sm:text-right">
                  <div><dt>Starting</dt><dd className="font-bold">{units.format(row.starting)} {row.item.unit}</dd></div>
                  <div><dt>Net sold</dt><dd className="font-bold">{units.format(row.sold)} ({percent.format(row.sold / row.starting)})</dd></div>
                  <div><dt>Remaining</dt><dd className="font-bold">{units.format(row.remaining)}</dd></div>
                  {bucket === "fast" && <div><dt>Sold in fast window</dt><dd className="font-bold">{units.format(row.fastSold)} ({percent.format(row.fastSold / row.starting)})</dd></div>}
                </dl>
              </li>
            ))}
          </ul>
          {(offset > 0 || data.count > pageSize) && (
            <nav aria-label="Stock movement pages" className="mt-4 flex flex-wrap items-center gap-2">
              <button type="button" className="btn btn-secondary min-h-11" disabled={offset === 0}
                onClick={() => setPage({ key: pageKey, number: offset / pageSize - 1 })}>Previous</button>
              <span className="text-sm">Page {offset / pageSize + 1}</span>
              <button type="button" className="btn btn-secondary min-h-11" disabled={offset + pageSize >= data.count}
                onClick={() => setPage({ key: pageKey, number: offset / pageSize + 1 })}>Next</button>
            </nav>
          )}
        </>
      )}
    </section>
  )
}
