import { useEffect, useMemo, useState } from "react"
import { apiRequest } from "./supabase"
import { InlineLoading } from "./loading/PerklynLoading"

type InsightCustomer = {
  id: number
  name: string
  phone: string
  points: number
}

type InsightActivity = {
  id: number | string
  businessId: number
  customerName: string
  phone: string
  type: "issued" | "claimed" | "adjusted" | "nfc_issued"
  points: number
  occurredAt: string
}

type LoyaltyInsight = InsightCustomer & {
  issuedPoints: number
  claimedPoints: number
  rewardsClaimed: number
  activityCount: number
  value: number
}

type PurchaseInsight = {
  customerName: string
  customerPhone: string
  productQuantity: number
  invoiceCount: number
  totalPaise: number
  pointsAwarded: number
  value: number
}

const normalizePhone = (phone: string) => phone.replace(/\D/g, "")

const formatCurrency = (paise: number) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(paise / 100)

function InsightLineGraph<T extends { value: number }>({
  data,
  name,
  valueLabel,
  color,
  onSelect,
  emptyLabel,
}: {
  data: T[]
  name: (item: T) => string
  valueLabel: (item: T) => string
  color: string
  onSelect: (item: T) => void
  emptyLabel: string
}) {
  const width = 820
  const height = 270
  const left = 54
  const right = 28
  const top = 26
  const bottom = 68
  const chartWidth = width - left - right
  const chartHeight = height - top - bottom
  const max = Math.max(1, ...data.map((item) => item.value))
  const points = data.map((item, index) => ({
    item,
    x:
      data.length === 1
        ? left + chartWidth / 2
        : left + (index / (data.length - 1)) * chartWidth,
    y: top + chartHeight - (item.value / max) * chartHeight,
  }))
  const path = points
    .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
    .join(" ")

  if (data.length === 0)
    return (
      <div className="insights-empty-graph">
        <span />
        <b>{emptyLabel}</b>
        <p>New activity will appear here automatically.</p>
      </div>
    )

  return (
    <div className="insights-line-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img">
        <title>Customer insight line graph</title>
        {[0, 0.25, 0.5, 0.75, 1].map((step) => {
          const y = top + chartHeight - step * chartHeight
          return (
            <g key={step}>
              <line
                x1={left}
                x2={width - right}
                y1={y}
                y2={y}
                className="insights-grid-line"
              />
              <text x={left - 10} y={y + 4} textAnchor="end">
                {Math.round(max * step).toLocaleString()}
              </text>
            </g>
          )
        })}
        <path d={path} fill="none" stroke={color} className="insights-line" />
        {points.map(({ item, x, y }) => (
          <g
            className="insights-data-point"
            key={`${name(item)}-${x}`}
            role="button"
            tabIndex={0}
            onClick={() => onSelect(item)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") onSelect(item)
            }}
          >
            <circle cx={x} cy={y} r="12" className="insights-point-hit" />
            <circle cx={x} cy={y} r="5.5" fill={color} />
            <text x={x} y={y - 13} textAnchor="middle" className="insights-value">
              {valueLabel(item)}
            </text>
            <text
              x={x}
              y={height - 24}
              textAnchor="middle"
              className="insights-name"
            >
              {name(item).length > 14
                ? `${name(item).slice(0, 12)}…`
                : name(item)}
            </text>
          </g>
        ))}
      </svg>
      <div className="insights-chart-hint">
        Select any point to view customer details
      </div>
    </div>
  )
}

export default function CustomerInsights({
  businessId,
  businessName,
  billingEnabled,
  customers,
  activities,
  onClose,
  onOpenBilling,
}: {
  businessId: number
  businessName: string
  billingEnabled: boolean
  customers: InsightCustomer[]
  activities: InsightActivity[]
  onClose: () => void
  onOpenBilling: () => void
}) {
  const [purchases, setPurchases] = useState<PurchaseInsight[]>([])
  const [loadingBilling, setLoadingBilling] = useState(billingEnabled)
  const [billingMessage, setBillingMessage] = useState("")
  const [selectedLoyalty, setSelectedLoyalty] =
    useState<LoyaltyInsight | null>(null)
  const [selectedPurchase, setSelectedPurchase] =
    useState<PurchaseInsight | null>(null)

  const loyalty = useMemo<LoyaltyInsight[]>(() => {
    const relevant = activities.filter(
      (activity) => Number(activity.businessId) === businessId,
    )
    return customers
      .map((customer) => {
        const phone = normalizePhone(customer.phone)
        const customerActivity = relevant.filter(
          (activity) => normalizePhone(activity.phone) === phone,
        )
        const issuedPoints = customerActivity
          .filter(
            (activity) =>
              activity.type === "issued" || activity.type === "nfc_issued",
          )
          .reduce((sum, activity) => sum + Number(activity.points || 0), 0)
        const claimed = customerActivity.filter(
          (activity) => activity.type === "claimed",
        )
        const claimedPoints = claimed.reduce(
          (sum, activity) => sum + Number(activity.points || 0),
          0,
        )
        return {
          ...customer,
          issuedPoints,
          claimedPoints,
          rewardsClaimed: claimed.length,
          activityCount: customerActivity.length,
          value: issuedPoints + claimedPoints || customer.points,
        }
      })
      .filter((customer) => customer.value > 0 || customer.activityCount > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 10)
      .reverse()
  }, [activities, businessId, customers])

  useEffect(() => {
    if (!billingEnabled) {
      setLoadingBilling(false)
      setPurchases([])
      return
    }
    let cancelled = false
    setLoadingBilling(true)
    setBillingMessage("")
    apiRequest<{ customers: Omit<PurchaseInsight, "value">[] }>(
      `/billing/insights/customers?businessId=${businessId}`,
    )
      .then((result) => {
        if (cancelled) return
        setPurchases(
          result.customers
            .map((customer) => ({
              ...customer,
              value: customer.productQuantity,
            }))
            .sort((a, b) => b.value - a.value)
            .slice(0, 10)
            .reverse(),
        )
      })
      .catch((error) => {
        if (!cancelled)
          setBillingMessage(
            error instanceof Error
              ? error.message
              : "Unable to load billing insights.",
          )
      })
      .finally(() => {
        if (!cancelled) setLoadingBilling(false)
      })
    return () => {
      cancelled = true
    }
  }, [billingEnabled, businessId])

  const mostLoyal = loyalty.length
    ? [...loyalty].sort((a, b) => b.value - a.value)[0]
    : null
  const mostRewards = loyalty.length
    ? [...loyalty].sort((a, b) => b.rewardsClaimed - a.rewardsClaimed)[0]
    : null

  return (
    <div className="customer-insights-workspace">
      <header className="customer-insights-header">
        <button type="button" onClick={onClose}>
          ← Back to business
        </button>
        <div>
          <span>Customer intelligence</span>
          <b>Customer Insights</b>
          <small>{businessName}</small>
        </div>
      </header>
      <main className="customer-insights-main">
        <section className="insights-intro">
          <div>
            <span>Live loyalty activity</span>
            <h1>See who keeps coming back.</h1>
            <p>
              Insights use the same customer balances, point activities, reward
              claims, and billing records used across Perklyn.
            </p>
          </div>
          <div className="insights-summary">
            <button
              type="button"
              disabled={!mostLoyal}
              onClick={() => mostLoyal && setSelectedLoyalty(mostLoyal)}
            >
              <span>Most loyal customer</span>
              <b>{mostLoyal?.name ?? "No activity yet"}</b>
              <small>
                {mostLoyal
                  ? `${mostLoyal.value.toLocaleString()} point activity`
                  : "Issue points to begin"}
              </small>
            </button>
            <button
              type="button"
              disabled={!mostRewards}
              onClick={() => mostRewards && setSelectedLoyalty(mostRewards)}
            >
              <span>Most rewards claimed</span>
              <b>{mostRewards?.name ?? "No claims yet"}</b>
              <small>
                {mostRewards
                  ? `${mostRewards.rewardsClaimed} reward claims`
                  : "Claims will appear here"}
              </small>
            </button>
          </div>
        </section>

        <section className="insights-chart-card">
          <div className="insights-card-heading">
            <div>
              <span>Loyalty leaders</span>
              <h2>Customer point and reward activity</h2>
              <p>
                Lifetime points issued plus points used for claimed rewards.
              </p>
            </div>
            <strong>{loyalty.length} customers</strong>
          </div>
          <InsightLineGraph
            data={loyalty}
            name={(customer) => customer.name}
            valueLabel={(customer) => customer.value.toLocaleString()}
            color="#8f2bd1"
            onSelect={setSelectedLoyalty}
            emptyLabel="No loyalty activity yet"
          />
        </section>

        <section className="insights-chart-card">
          <div className="insights-card-heading">
            <div>
              <span>Billing customer volume</span>
              <h2>Customers buying the most products</h2>
              <p>Total product quantity from completed customer invoices.</p>
            </div>
            {billingEnabled && (
              <strong>{purchases.length} customers</strong>
            )}
          </div>
          {!billingEnabled ? (
            <div className="insights-billing-locked">
              <div className="insights-locked-graph" aria-hidden="true">
                <svg viewBox="0 0 820 220">
                  <path d="M45 175 L180 140 L315 158 L455 85 L605 110 L770 34" />
                  {[45, 180, 315, 455, 605, 770].map((x, index) => (
                    <circle
                      key={x}
                      cx={x}
                      cy={[175, 140, 158, 85, 110, 34][index]}
                      r="5"
                    />
                  ))}
                </svg>
              </div>
              <div>
                <span>Billing required</span>
                <b>Activate the billing system</b>
                <p>
                  Product quantity insights become available after Billing /
                  POS is enabled and customer invoices are created.
                </p>
                <button type="button" onClick={onOpenBilling}>
                  Open Billing / POS
                </button>
              </div>
            </div>
          ) : loadingBilling ? (
            <div className="insights-loading"><InlineLoading label="Loading billing insights" /></div>
          ) : billingMessage ? (
            <div className="insights-error" role="alert">
              {billingMessage}
            </div>
          ) : (
            <InsightLineGraph
              data={purchases}
              name={(customer) => customer.customerName}
              valueLabel={(customer) =>
                customer.productQuantity.toLocaleString()
              }
              color="#ec4d9d"
              onSelect={setSelectedPurchase}
              emptyLabel="No customer product purchases yet"
            />
          )}
        </section>
      </main>

      {selectedLoyalty && (
        <div
          className="insight-detail-backdrop"
          onMouseDown={() => setSelectedLoyalty(null)}
        >
          <section
            className="insight-detail-island"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button type="button" onClick={() => setSelectedLoyalty(null)}>
              ×
            </button>
            <span>Loyalty customer</span>
            <h3>{selectedLoyalty.name}</h3>
            <p>{selectedLoyalty.phone}</p>
            <div className="insight-detail-grid">
              <div>
                <small>Current balance</small>
                <b>{selectedLoyalty.points.toLocaleString()} pts</b>
              </div>
              <div>
                <small>Points issued</small>
                <b>{selectedLoyalty.issuedPoints.toLocaleString()}</b>
              </div>
              <div>
                <small>Rewards claimed</small>
                <b>{selectedLoyalty.rewardsClaimed}</b>
              </div>
              <div>
                <small>Claimed points</small>
                <b>{selectedLoyalty.claimedPoints.toLocaleString()}</b>
              </div>
            </div>
          </section>
        </div>
      )}

      {selectedPurchase && (
        <div
          className="insight-detail-backdrop"
          onMouseDown={() => setSelectedPurchase(null)}
        >
          <section
            className="insight-detail-island purchase"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button type="button" onClick={() => setSelectedPurchase(null)}>
              ×
            </button>
            <span>Billing customer</span>
            <h3>{selectedPurchase.customerName}</h3>
            <p>{selectedPurchase.customerPhone}</p>
            <div className="insight-detail-grid">
              <div>
                <small>Products purchased</small>
                <b>{selectedPurchase.productQuantity.toLocaleString()}</b>
              </div>
              <div>
                <small>Invoices</small>
                <b>{selectedPurchase.invoiceCount}</b>
              </div>
              <div>
                <small>Total billed</small>
                <b>{formatCurrency(selectedPurchase.totalPaise)}</b>
              </div>
              <div>
                <small>Points awarded</small>
                <b>{selectedPurchase.pointsAwarded.toLocaleString()}</b>
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
