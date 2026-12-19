import { FormEvent, useEffect, useMemo, useState } from "react"
import { apiRequest } from "../supabase"
import { InlineLoading, useScreenLoading } from "../loading/PerklynLoading"
import { formatInr, rupeesToPaise } from "./calculations"
import type { GstRateBps } from "./types"

type Merchant = {
  id: number
  name: string
}
type JournalLine = {
  accountCode: string
  debitPaise: number
  creditPaise: number
}
type JournalEntry = {
  id: string
  entryDate: string
  entryType: string
  description: string
  reference: string
  sourceType: "manual" | "opening" | "invoice" | "credit_note"
  voidedAt: string | null
  voidReason?: string
  createdAt: string
  lines: JournalLine[]
}
type AccountsData = {
  profile: null | {
    businessId: number
    startedAt: string
    openingStockPaise: number
  }
  inventory: {
    stockedItemCount: number
    missingCostCount: number
    costValuePaise: number
    sellingEstimatePaise: number
  }
  accountNames: Record<string, string>
  entries: JournalEntry[]
  earliestInvoiceDate?: string | null
}
type EntryType = "expense" | "purchase" | "capital" | "withdrawal" | "other_income" | "transfer"

const today = () => new Date().toISOString().slice(0, 10)
const moneyValue = (paise: number) => (paise ? String(paise / 100) : "")
const paymentOptions = [
  ["CASH", "Cash"],
  ["BANK", "Bank"],
  ["UPI", "UPI"],
  ["CARD", "Card"],
] as const
const expenseOptions = [
  ["EXPENSE_GENERAL", "General expense"],
  ["EXPENSE_RENT", "Rent"],
  ["EXPENSE_SALARY", "Salary and wages"],
  ["EXPENSE_UTILITIES", "Utilities"],
  ["EXPENSE_TRANSPORT", "Transport"],
  ["EXPENSE_MARKETING", "Marketing"],
  ["EXPENSE_OTHER", "Other expense"],
] as const
const entryTypeLabels: Record<EntryType, string> = {
  expense: "Expense",
  purchase: "Purchase",
  capital: "Owner capital",
  withdrawal: "Owner withdrawal",
  other_income: "Other income",
  transfer: "Transfer",
}

const emptyDraft = () => ({
  entryType: "expense" as EntryType,
  entryDate: today(),
  description: "",
  reference: "",
  amount: "",
  paymentAccount: "CASH",
  destinationAccount: "BANK",
  categoryAccount: "EXPENSE_GENERAL",
  taxMode: "none",
  gstRateBps: 0 as GstRateBps,
})

const entryTotal = (entry: JournalEntry) =>
  entry.lines.reduce((sum, line) => sum + Number(line.debitPaise), 0)

const downloadCsv = (
  entries: JournalEntry[],
  names: Record<string, string>,
) => {
  const rows = [
    [
      "Date",
      "Type",
      "Description",
      "Reference",
      "Source",
      "Account",
      "Debit",
      "Credit",
      "Status",
    ],
    ...entries.flatMap((entry) =>
      entry.lines.map((line) => [
        entry.entryDate,
        entry.entryType,
        entry.description,
        entry.reference,
        entry.sourceType,
        names[line.accountCode] ?? line.accountCode,
        (line.debitPaise / 100).toFixed(2),
        (line.creditPaise / 100).toFixed(2),
        entry.voidedAt ? "Voided" : "Posted",
      ]),
    ),
  ]
  const csv = rows
    .map((row) =>
      row
        .map((cell) => `"${String(cell ?? "").replaceAll('"', '""')}"`)
        .join(","),
    )
    .join("\n")
  const url = URL.createObjectURL(
    new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }),
  )
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = `perklyn-accounts-${today()}.csv`
  anchor.click()
  URL.revokeObjectURL(url)
}

export default function AccountsWorkspace({
  merchant,
}: {
  merchant: Merchant
}) {
  const [data, setData] = useState<AccountsData | null>(null)
  const [opening, setOpening] = useState(true)
  const [retry, setRetry] = useState(0)
  useScreenLoading(opening && !data, "Opening Accounts", 175, Boolean(data))
  const [tab, setTab] = useState<"overview" | "entry" | "journal" | "reports">(
    "overview",
  )
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [editingId, setEditingId] = useState("")
  const [draft, setDraft] = useState(emptyDraft)
  const [setup, setSetup] = useState({
    startedAt: today(),
    cash: "",
    bank: "",
    upi: "",
    card: "",
    stock: "",
  })

  const load = async (signal?: AbortSignal) => {
    const result = await apiRequest<AccountsData>(
      `/billing/accounts?businessId=${merchant.id}`,
      { signal },
    )
    if (signal?.aborted) return
    setData(result)
    if (!result.profile) {
      const suggestedStock =
        result.inventory.missingCostCount > 0
          ? result.inventory.sellingEstimatePaise
          : result.inventory.costValuePaise
      setSetup((current) => ({
        ...current,
        startedAt: result.earliestInvoiceDate ?? current.startedAt,
        stock: moneyValue(suggestedStock),
      }))
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    setOpening(true)
    setMessage("")
    load(AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]))
      .catch((error) => {
        if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "Unable to load accounts.")
      })
      .finally(() => { if (!controller.signal.aborted) setOpening(false) })
    return () => controller.abort()
  }, [merchant.id, retry])

  const activeEntries = useMemo(
    () => (data?.entries ?? []).filter((entry) => !entry.voidedAt),
    [data],
  )
  const periodEntries = useMemo(
    () =>
      activeEntries.filter(
        (entry) =>
          (!from || entry.entryDate >= from) && (!to || entry.entryDate <= to),
      ),
    [activeEntries, from, to],
  )
  const accountBalance = (code: string, entries = periodEntries) =>
    entries.reduce(
      (sum, entry) =>
        sum +
        entry.lines
          .filter((line) => line.accountCode === code)
          .reduce(
            (lineSum, line) =>
              lineSum + Number(line.debitPaise) - Number(line.creditPaise),
            0,
          ),
      0,
    )
  const report = useMemo(() => {
    const debitBalance = (code: string) => accountBalance(code)
    const creditBalance = (code: string) => -accountBalance(code)
    const expenseCodes = expenseOptions.map(([code]) => code)
    const sales = creditBalance("SALES")
    const otherIncome = creditBalance("OTHER_INCOME")
    const purchases = debitBalance("PURCHASES")
    const expenses = expenseCodes.reduce(
      (sum, code) => sum + debitBalance(code),
      0,
    )
    const openingStock = data?.profile?.openingStockPaise ?? 0
    const closingStock = data?.inventory.costValuePaise ?? 0
    const costOfGoods = openingStock + purchases - closingStock
    const grossProfit = sales - costOfGoods
    const netProfit = grossProfit + otherIncome - expenses
    const outputTax =
      creditBalance("OUTPUT_CGST") +
      creditBalance("OUTPUT_SGST") +
      creditBalance("OUTPUT_IGST")
    const inputTax =
      debitBalance("INPUT_CGST") +
      debitBalance("INPUT_SGST") +
      debitBalance("INPUT_IGST")
    return {
      sales,
      otherIncome,
      purchases,
      expenses,
      openingStock,
      closingStock,
      costOfGoods,
      grossProfit,
      netProfit,
      outputTax,
      inputTax,
      gstPayable: outputTax - inputTax,
    }
  }, [data, periodEntries])
  const balanceSheet = useMemo(() => {
    if (!data)
      return {
        assets: 0,
        liabilities: 0,
        equity: 0,
        difference: 0,
      }
    const balance = (code: string) => accountBalance(code, activeEntries)
    const credit = (code: string) => -balance(code)
    const paymentAssets = paymentOptions.reduce(
      (sum, [code]) => sum + balance(code),
      0,
    )
    const inputTax =
      balance("INPUT_CGST") + balance("INPUT_SGST") + balance("INPUT_IGST")
    const outputTax =
      credit("OUTPUT_CGST") + credit("OUTPUT_SGST") + credit("OUTPUT_IGST")
    const sales = credit("SALES")
    const otherIncome = credit("OTHER_INCOME")
    const purchases = balance("PURCHASES")
    const expenses = expenseOptions.reduce(
      (sum, [code]) => sum + balance(code),
      0,
    )
    const profit =
      sales +
      otherIncome -
      ((data.profile?.openingStockPaise ?? 0) +
        purchases -
        data.inventory.costValuePaise) -
      expenses
    const assets = paymentAssets + inputTax + data.inventory.costValuePaise
    const liabilities = outputTax
    const equity = credit("OWNER_CAPITAL") + profit - balance("OWNER_DRAWINGS")
    return {
      assets,
      liabilities,
      equity,
      difference: assets - liabilities - equity,
    }
  }, [activeEntries, data])

  const initialize = async (event: FormEvent) => {
    event.preventDefault()
    if (
      data?.inventory.missingCostCount &&
      !window.confirm(
        "Some stocked products have no cost price. The opening stock value shown uses selling prices for guidance. Confirm that you reviewed and corrected the total before continuing.",
      )
    )
      return
    setBusy(true)
    setMessage("")
    try {
      await apiRequest("/billing/accounts/setup", {
        method: "POST",
        body: JSON.stringify({
          businessId: merchant.id,
          startedAt: setup.startedAt,
          openingCashPaise: rupeesToPaise(setup.cash),
          openingBankPaise: rupeesToPaise(setup.bank),
          openingUpiPaise: rupeesToPaise(setup.upi),
          openingCardPaise: rupeesToPaise(setup.card),
          openingStockPaise: rupeesToPaise(setup.stock),
        }),
      })
      await load()
      setMessage(
        "Accounts started. Existing bills are now included automatically.",
      )
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to start accounts.",
      )
    } finally {
      setBusy(false)
    }
  }

  const saveEntry = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage("")
    try {
      await apiRequest(
        editingId
          ? `/billing/accounts/entries/${editingId}`
          : "/billing/accounts/entries",
        {
          method: editingId ? "PUT" : "POST",
          body: JSON.stringify({
            businessId: merchant.id,
            ...draft,
            amountPaise: rupeesToPaise(draft.amount),
          }),
        },
      )
      setDraft(emptyDraft())
      setEditingId("")
      await load()
      setTab("journal")
      setMessage(
        editingId ? "Correction posted with audit history." : "Entry posted.",
      )
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to save entry.",
      )
    } finally {
      setBusy(false)
    }
  }

  const correctEntry = (entry: JournalEntry) => {
    const paymentLine =
      entry.lines.find(
        (line) =>
          paymentOptions.some(([code]) => code === line.accountCode) &&
          line.creditPaise > 0,
      ) ??
      entry.lines.find((line) =>
        paymentOptions.some(([code]) => code === line.accountCode),
      )
    const tax =
      entry.lines
        .filter((line) => line.accountCode.startsWith("INPUT_"))
        .reduce((sum, line) => sum + line.debitPaise, 0) || 0
    const base = entryTotal(entry) - tax
    const approximateRate =
      base > 0
        ? ([0, 500, 1200, 1800, 2800] as GstRateBps[]).reduce((best, rate) =>
            Math.abs(rate - (tax * 10000) / base) <
            Math.abs(best - (tax * 10000) / base)
              ? rate
              : best,
          )
        : 0
    const expenseLine = entry.lines.find((line) =>
      line.accountCode.startsWith("EXPENSE_"),
    )
    const destinationLine = entry.lines.find(
      (line) =>
        line.debitPaise > 0 &&
        paymentOptions.some(([code]) => code === line.accountCode),
    )
    setDraft({
      entryType: entry.entryType as EntryType,
      entryDate: entry.entryDate,
      description: entry.description,
      reference: entry.reference,
      amount: moneyValue(entryTotal(entry)),
      paymentAccount: paymentLine?.accountCode ?? "CASH",
      destinationAccount: destinationLine?.accountCode ?? "BANK",
      categoryAccount: expenseLine?.accountCode ?? "EXPENSE_GENERAL",
      taxMode: entry.lines.some((line) => line.accountCode === "INPUT_IGST")
        ? "interstate"
        : tax > 0
          ? "local"
          : "none",
      gstRateBps: approximateRate,
    })
    setEditingId(entry.id)
    setTab("entry")
  }

  const voidEntry = async (entry: JournalEntry) => {
    const reason = window.prompt(
      `Why are you voiding “${entry.description}”?`,
      "Entered by mistake",
    )
    if (!reason) return
    setBusy(true)
    try {
      await apiRequest(`/billing/accounts/entries/${entry.id}/void`, {
        method: "POST",
        body: JSON.stringify({ businessId: merchant.id, reason }),
      })
      await load()
      setMessage("Entry voided. Its audit record has been retained.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to void entry.",
      )
    } finally {
      setBusy(false)
    }
  }

  if (!data)
    return (
      <section className="billing-panel accounts-loading">
        <b>{opening ? <InlineLoading label="Loading accounts" /> : "Accounts could not load"}</b>
        {!opening && message && (
          <>
            <span>{message}</span>
            <button className="btn min-h-11" type="button" onClick={() => setRetry((value) => value + 1)}>
              Try again
            </button>
          </>
        )}
      </section>
    )

  if (!data.profile)
    return (
      <form className="billing-panel accounts-setup" onSubmit={initialize}>
        <div className="billing-section-head">
          <div>
            <span>One-time setup</span>
            <b>Start accounts for {merchant.name}</b>
          </div>
        </div>
        <p>
          Enter balances at the start of your accounting period. Existing bills
          from this date are posted automatically. These opening amounts are not
          counted as purchases or current-period income.
        </p>
        <div className="accounts-setup-grid">
          <label>
            Accounts start date
            <input
              className="field"
              required
              type="date"
              value={setup.startedAt}
              max={today()}
              onChange={(event) =>
                setSetup({ ...setup, startedAt: event.target.value })
              }
            />
          </label>
          {(["cash", "bank", "upi", "card"] as const).map((field) => (
            <label key={field}>
              Opening {field.toUpperCase()} ₹
              <input
                className="field"
                type="number"
                min="0"
                step=".01"
                value={setup[field]}
                onChange={(event) =>
                  setSetup({ ...setup, [field]: event.target.value })
                }
              />
            </label>
          ))}
          <label>
            Opening stock value ₹
            <input
              className="field"
              required
              type="number"
              min="0"
              step=".01"
              value={setup.stock}
              onChange={(event) =>
                setSetup({ ...setup, stock: event.target.value })
              }
            />
          </label>
        </div>
        <div className="accounts-valuation-note">
          <b>Stock valuation check</b>
          <span>
            Cost value available: {formatInr(data.inventory.costValuePaise)} ·
            Selling-price estimate:{" "}
            {formatInr(data.inventory.sellingEstimatePaise)}
          </span>
          {data.inventory.missingCostCount > 0 ? (
            <strong>
              {data.inventory.missingCostCount} stocked product
              {data.inventory.missingCostCount === 1 ? "" : "s"} have no cost
              price. Review the suggested opening value or add product costs in
              Catalog before starting.
            </strong>
          ) : (
            <small>Every stocked product has a cost price.</small>
          )}
        </div>
        {message && <div className="billing-message">{message}</div>}
        <button className="btn" disabled={busy}>
          {busy ? <InlineLoading label="Starting accounts" /> : "Start accounts"}
        </button>
      </form>
    )

  return (
    <div className="accounts-workspace">
      {message && <div className="billing-message">{message}</div>}
      <section className="billing-panel accounts-toolbar">
        <div>
          <span>Accounts</span>
          <b>Books from {data.profile.startedAt}</b>
        </div>
        <nav aria-label="Accounts sections">
          {(["overview", "entry", "journal", "reports"] as const).map(
            (item) => (
              <button
                type="button"
                key={item}
                className={tab === item ? "active" : ""}
                onClick={() => setTab(item)}
              >
                {item === "entry" ? "Add entry" : item}
              </button>
            ),
          )}
        </nav>
      </section>

      {tab === "overview" && (
        <>
          <div className="accounts-metrics">
            <article>
              <span>Net sales</span>
              <strong>{formatInr(report.sales)}</strong>
              <small>GST excluded, refunds reversed</small>
            </article>
            <article>
              <span>Cash balance</span>
              <strong>
                {formatInr(accountBalance("CASH", activeEntries))}
              </strong>
              <small>From bills and entries</small>
            </article>
            <article>
              <span>Net profit</span>
              <strong>{formatInr(report.netProfit)}</strong>
              <small>Using periodic stock valuation</small>
            </article>
            <article>
              <span>GST payable</span>
              <strong>{formatInr(report.gstPayable)}</strong>
              <small>Output GST less input GST</small>
            </article>
          </div>
          <section className="billing-panel">
            <div className="billing-section-head">
              <div>
                <span>Recent activity</span>
                <b>Automatic and manual entries</b>
              </div>
              <button type="button" onClick={() => setTab("entry")}>
                Add expense or purchase
              </button>
            </div>
            <div className="accounts-journal">
              {activeEntries.slice(0, 8).map((entry) => (
                <div key={entry.id}>
                  <span>
                    <b>{entry.description}</b>
                    <small>
                      {entry.entryDate} · {entry.sourceType.replace("_", " ")}
                    </small>
                  </span>
                  <strong>{formatInr(entryTotal(entry))}</strong>
                </div>
              ))}
            </div>
          </section>
        </>
      )}

      {tab === "entry" && (
        <form
          className="billing-panel accounts-entry-form"
          onSubmit={saveEntry}
        >
          <div className="billing-section-head">
            <div>
              <span>{editingId ? "Audited correction" : "Manual entry"}</span>
              <b>{editingId ? "Post corrected entry" : "What happened?"}</b>
            </div>
            {editingId && (
              <button
                type="button"
                onClick={() => {
                  setEditingId("")
                  setDraft(emptyDraft())
                }}
              >
                Cancel correction
              </button>
            )}
          </div>
          <div className="accounts-entry-types">
            {(Object.keys(entryTypeLabels) as EntryType[]).map((type) => (
              <button
                type="button"
                key={type}
                className={draft.entryType === type ? "active" : ""}
                onClick={() => setDraft({ ...draft, entryType: type })}
              >
                {entryTypeLabels[type]}
              </button>
            ))}
          </div>
          <div className="accounts-form-grid">
            <label>
              Date
              <input
                className="field"
                required
                type="date"
                min={data.profile.startedAt}
                max={today()}
                value={draft.entryDate}
                onChange={(event) =>
                  setDraft({ ...draft, entryDate: event.target.value })
                }
              />
            </label>
            <label>
              Total amount ₹
              <input
                className="field"
                required
                type="number"
                min=".01"
                step=".01"
                value={draft.amount}
                onChange={(event) =>
                  setDraft({ ...draft, amount: event.target.value })
                }
              />
            </label>
            <label>
              {draft.entryType === "transfer" ? "From account" : "Paid via"}
              <select
                className="field"
                value={draft.paymentAccount}
                onChange={(event) =>
                  setDraft({ ...draft, paymentAccount: event.target.value })
                }
              >
                {paymentOptions.map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {draft.entryType === "transfer" && (
              <label>
                To account
                <select
                  className="field"
                  value={draft.destinationAccount}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      destinationAccount: event.target.value,
                    })
                  }
                >
                  {paymentOptions.map(([value, label]) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {draft.entryType === "expense" && (
              <label>
                Expense category
                <select
                  className="field"
                  value={draft.categoryAccount}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      categoryAccount: event.target.value,
                    })
                  }
                >
                  {expenseOptions.map(([value, label]) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(draft.entryType === "expense" ||
              draft.entryType === "purchase") && (
              <>
                <label>
                  GST treatment
                  <select
                    className="field"
                    value={draft.taxMode}
                    onChange={(event) =>
                      setDraft({ ...draft, taxMode: event.target.value })
                    }
                  >
                    <option value="none">No input GST</option>
                    <option value="local">Local · CGST + SGST</option>
                    <option value="interstate">Interstate · IGST</option>
                  </select>
                </label>
                <label>
                  GST rate
                  <select
                    className="field"
                    disabled={draft.taxMode === "none"}
                    value={draft.gstRateBps}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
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
              </>
            )}
            <label className="accounts-wide">
              Description
              <input
                className="field"
                required
                maxLength={180}
                placeholder="e.g. Shop rent for April"
                value={draft.description}
                onChange={(event) =>
                  setDraft({ ...draft, description: event.target.value })
                }
              />
            </label>
            <label className="accounts-wide">
              Reference <small>(optional)</small>
              <input
                className="field"
                maxLength={100}
                placeholder="Supplier, bill number, or note"
                value={draft.reference}
                onChange={(event) =>
                  setDraft({ ...draft, reference: event.target.value })
                }
              />
            </label>
          </div>
          {draft.entryType === "purchase" && (
            <div className="accounts-inline-note">
              This purchase updates accounts only. It does not change catalog
              quantities, so inventory is never counted twice.
            </div>
          )}
          <button className="btn" disabled={busy}>
            {busy ? <InlineLoading label="Posting entry" /> : editingId ? "Post correction" : "Post entry"}
          </button>
        </form>
      )}

      {tab === "journal" && (
        <section className="billing-panel">
          <div className="billing-section-head">
            <div>
              <span>Audit trail</span>
              <b>{data.entries.length} journal entries</b>
            </div>
            <button
              type="button"
              onClick={() => downloadCsv(data.entries, data.accountNames)}
            >
              Export CSV
            </button>
          </div>
          <div className="accounts-journal">
            {data.entries.map((entry) => (
              <div
                key={entry.id}
                className={entry.voidedAt ? "accounts-entry-voided" : ""}
              >
                <span>
                  <b>{entry.description}</b>
                  <small>
                    {entry.entryDate} · {entry.entryType.replace("_", " ")} ·{" "}
                    {entry.sourceType.replace("_", " ")}
                    {entry.reference ? ` · ${entry.reference}` : ""}
                  </small>
                  <small>
                    {entry.lines
                      .map(
                        (line) =>
                          `${data.accountNames[line.accountCode] ?? line.accountCode} ${
                            line.debitPaise ? "Dr" : "Cr"
                          } ${formatInr(line.debitPaise || line.creditPaise)}`,
                      )
                      .join(" · ")}
                  </small>
                  {entry.voidedAt && (
                    <em>Voided · {entry.voidReason || "No reason recorded"}</em>
                  )}
                </span>
                <strong>{formatInr(entryTotal(entry))}</strong>
                {entry.sourceType === "manual" && !entry.voidedAt && (
                  <div className="accounts-entry-actions">
                    <button type="button" onClick={() => correctEntry(entry)}>
                      Correct
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => voidEntry(entry)}
                    >
                      Void
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === "reports" && (
        <div className="accounts-reports">
          <section className="billing-panel accounts-period">
            <div>
              <span>Report period</span>
              <b>Filter profit, GST, and activity</b>
            </div>
            <label>
              From
              <input
                className="field"
                type="date"
                min={data.profile.startedAt}
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label>
              To
              <input
                className="field"
                type="date"
                min={from || data.profile.startedAt}
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </label>
            <button
              type="button"
              onClick={() => {
                setFrom("")
                setTo("")
              }}
            >
              All time
            </button>
          </section>
          {data.inventory.missingCostCount > 0 && (
            <div className="accounts-warning">
              Stock valuation is incomplete because{" "}
              {data.inventory.missingCostCount} stocked product
              {data.inventory.missingCostCount === 1 ? "" : "s"} need a cost
              price in Catalog. Profit and balance-sheet stock are marked as
              provisional until those costs are added.
            </div>
          )}
          <div className="accounts-report-grid">
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Profit & loss</span>
                  <b>Income and costs</b>
                </div>
              </div>
              {[
                ["Net sales", report.sales],
                ["Other income", report.otherIncome],
                ["Opening stock", report.openingStock],
                ["Purchases", report.purchases],
                ["Less closing stock", -report.closingStock],
                ["Cost of goods sold", report.costOfGoods],
                ["Operating expenses", report.expenses],
                ["Net profit", report.netProfit],
              ].map(([label, value]) => (
                <div className="accounts-report-row" key={String(label)}>
                  <span>{label}</span>
                  <strong>{formatInr(Number(value))}</strong>
                </div>
              ))}
            </section>
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>GST summary</span>
                  <b>Tax collected and paid</b>
                </div>
              </div>
              {[
                ["Output GST on sales", report.outputTax],
                ["Input GST on purchases/expenses", report.inputTax],
                ["Net GST payable", report.gstPayable],
              ].map(([label, value]) => (
                <div className="accounts-report-row" key={String(label)}>
                  <span>{label}</span>
                  <strong>{formatInr(Number(value))}</strong>
                </div>
              ))}
            </section>
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Balances</span>
                  <b>Cash and payment accounts</b>
                </div>
              </div>
              {paymentOptions.map(([code, label]) => (
                <div className="accounts-report-row" key={code}>
                  <span>{label}</span>
                  <strong>
                    {formatInr(accountBalance(code, activeEntries))}
                  </strong>
                </div>
              ))}
              <div className="accounts-report-row">
                <span>Closing stock at cost</span>
                <strong>{formatInr(report.closingStock)}</strong>
              </div>
            </section>
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Balance sheet</span>
                  <b>Current position</b>
                </div>
              </div>
              {[
                ["Total assets", balanceSheet.assets],
                ["Total liabilities", balanceSheet.liabilities],
                ["Owner equity and retained profit", balanceSheet.equity],
                ["Balance check", balanceSheet.difference],
              ].map(([label, value]) => (
                <div className="accounts-report-row" key={String(label)}>
                  <span>{label}</span>
                  <strong>{formatInr(Number(value))}</strong>
                </div>
              ))}
              <small>
                The balance check should be ₹0.00 when all stocked products have
                cost prices.
              </small>
            </section>
            <section className="billing-panel">
              <div className="billing-section-head">
                <div>
                  <span>Stock valuation</span>
                  <b>{data.inventory.stockedItemCount} stocked products</b>
                </div>
              </div>
              <div className="accounts-report-row">
                <span>Value using entered costs</span>
                <strong>{formatInr(data.inventory.costValuePaise)}</strong>
              </div>
              <div className="accounts-report-row">
                <span>Selling-price estimate</span>
                <strong>
                  {formatInr(data.inventory.sellingEstimatePaise)}
                </strong>
              </div>
              <div className="accounts-report-row">
                <span>Missing product costs</span>
                <strong>{data.inventory.missingCostCount}</strong>
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  )
}
