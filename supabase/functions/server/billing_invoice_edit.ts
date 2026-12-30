type EditedInvoiceTotals = {
  subtotalPaise: number
  lineDiscountPaise: number
  cartDiscountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
}

export function invoiceEditAmounts(
  quote: EditedInvoiceTotals,
  invoice: { points_awarded: number | string },
) {
  return {
    p_totals: {
      subtotal_paise: quote.subtotalPaise,
      line_discount_paise: quote.lineDiscountPaise,
      cart_discount_paise: quote.cartDiscountPaise,
      taxable_paise: quote.taxablePaise,
      cgst_paise: quote.cgstPaise,
      sgst_paise: quote.sgstPaise,
      igst_paise: quote.igstPaise,
      total_paise: quote.totalPaise,
    },
    // The existing RPC writes to loyalty only when this differs from the stored award.
    p_points_awarded: Number(invoice.points_awarded),
  }
}
