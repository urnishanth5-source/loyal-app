import { expect, it } from "vitest"
import { invoiceEditAmounts } from "./billing_invoice_edit"

it.each([5000, 15000])("preserves the original loyalty award when editing the total to %i paise", (totalPaise) => {
  const invoice = { customer_phone: "919876543210", points_awarded: "100" }
  const quote = {
    subtotalPaise: 15000,
    lineDiscountPaise: 0,
    cartDiscountPaise: 15000 - totalPaise,
    taxablePaise: totalPaise,
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: 0,
    totalPaise,
  }
  expect(invoiceEditAmounts(quote, invoice)).toEqual({
    p_totals: {
      subtotal_paise: 15000, line_discount_paise: 0, cart_discount_paise: 15000 - totalPaise,
      taxable_paise: totalPaise, cgst_paise: 0, sgst_paise: 0, igst_paise: 0, total_paise: totalPaise,
    },
    p_points_awarded: 100,
  })
})
