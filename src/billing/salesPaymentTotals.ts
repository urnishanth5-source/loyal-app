import type { BillingInvoiceSummary } from "./types"

export const salesPaymentMethods = [
  { mode: "cash", label: "Cash" },
  { mode: "upi", label: "UPI" },
  { mode: "card", label: "Card" },
] as const

export function salesPaymentTotals(invoices: readonly Pick<BillingInvoiceSummary, "transactionType" | "recordedPayments">[]) {
  const totals = { cash: 0, upi: 0, card: 0 }
  for (const invoice of invoices) {
    if (invoice.transactionType !== "sale") continue
    for (const { mode, amountPaise } of invoice.recordedPayments ?? []) {
      if (mode === "cash" || mode === "upi" || mode === "card") totals[mode] += amountPaise
    }
  }
  return totals
}
