import { expect, it } from "vitest"
import { salesPaymentTotals } from "./salesPaymentTotals"

it("counts split payments separately, not unpaid balances or return bills", () => {
  expect(salesPaymentTotals([
    { transactionType: "sale", recordedPayments: [{ mode: "cash", amountPaise: 1500 }, { mode: "upi", amountPaise: 2500 }] },
    { transactionType: "sale", recordedPayments: [] },
    { transactionType: "sale", recordedPayments: [{ mode: "cash", amountPaise: 500 }, { mode: "card", amountPaise: 6000 }] },
    { transactionType: "return", recordedPayments: [{ mode: "cash", amountPaise: 2000 }] },
  ])).toEqual({ cash: 2000, upi: 2500, card: 6000 })
})

it("shows zero for each method when there are no recorded sale payments", () => {
  expect(salesPaymentTotals([])).toEqual({ cash: 0, upi: 0, card: 0 })
})
