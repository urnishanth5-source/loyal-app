import type {
  BillingTotals,
  CalculatedLine,
  CartLine,
} from "./types"

const clampMoney = (value: number) =>
  Math.max(0, Math.round(Number.isFinite(value) ? value : 0))

export function billingPercentageDiscountPaise(lines: CartLine[], percentage: number) {
  const net = lines.reduce((sum, line) => {
    if (line.lineType === "return" || !line.name.trim() || line.quantity <= 0 || line.unitPricePaise < 0) return sum
    return sum + Math.max(0, clampMoney(line.unitPricePaise * line.quantity) - clampMoney(line.lineDiscountPaise))
  }, 0)
  return clampMoney(net * Math.min(100, Math.max(0, percentage)) / 100)
}

const splitTax = (taxPaise: number, interstate: boolean) =>
  interstate
    ? { cgstPaise: 0, sgstPaise: 0, igstPaise: taxPaise }
    : {
        cgstPaise: Math.floor(taxPaise / 2),
        sgstPaise: taxPaise - Math.floor(taxPaise / 2),
        igstPaise: 0,
      }

export function calculateBillingTotals(
  inputLines: CartLine[],
  cartDiscountPaise: number,
  sellerStateCode: string,
  placeOfSupplyCode: string,
): BillingTotals {
  const lines = inputLines.filter(
    (line) =>
      line.name.trim() &&
      line.quantity > 0 &&
      line.unitPricePaise >= 0,
  )
  const bases = lines.map((line) => {
    const sign = line.lineType === "return" ? -1 : 1
    const grossBeforeDiscountPaise = clampMoney(
      line.unitPricePaise * line.quantity,
    )
    const lineDiscountPaise =
      sign < 0
        ? 0
        : Math.min(
            clampMoney(line.lineDiscountPaise),
            grossBeforeDiscountPaise,
          )
    return {
      sign,
      grossBeforeDiscountPaise,
      lineDiscountPaise,
      netPaise: grossBeforeDiscountPaise - lineDiscountPaise,
    }
  })
  const purchaseNetTotal = bases.reduce(
    (sum, line) => sum + (line.sign > 0 ? line.netPaise : 0),
    0,
  )
  const appliedCartDiscount = Math.min(
    clampMoney(cartDiscountPaise),
    purchaseNetTotal,
  )
  const allocations = bases.map((line) =>
    line.sign > 0 && purchaseNetTotal
      ? Math.floor(
          (appliedCartDiscount * line.netPaise) / purchaseNetTotal,
        )
      : 0,
  )
  let remainder =
    appliedCartDiscount - allocations.reduce((sum, value) => sum + value, 0)
  const allocationOrder = bases
    .map((line, index) => ({
      index,
      fraction: line.sign > 0 && purchaseNetTotal
        ? (appliedCartDiscount * line.netPaise) % purchaseNetTotal
        : 0,
    }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (const item of allocationOrder) {
    if (remainder <= 0) break
    allocations[item.index] += 1
    remainder -= 1
  }

  const interstate =
    Boolean(sellerStateCode) &&
    Boolean(placeOfSupplyCode) &&
    sellerStateCode !== placeOfSupplyCode
  const calculatedLines: CalculatedLine[] = lines.map((line, index) => {
    const base = bases[index]
    const allocatedCartDiscountPaise = allocations[index]
    const discountedPaise = Math.max(
      0,
      base.netPaise - allocatedCartDiscountPaise,
    )
    let taxablePaise: number
    let taxPaise: number
    if (line.priceIncludesTax) {
      taxablePaise = Math.round(
        (discountedPaise * 10000) / (10000 + line.gstRateBps),
      )
      taxPaise = discountedPaise - taxablePaise
    } else {
      taxablePaise = discountedPaise
      taxPaise = Math.round((taxablePaise * line.gstRateBps) / 10000)
    }
    const taxes = splitTax(taxPaise, interstate)
    const sign = base.sign
    return {
      ...line,
      lineType: line.lineType === "return" ? "return" : "purchase",
      lineNumber: index + 1,
      lineDiscountPaise: base.lineDiscountPaise * sign,
      grossBeforeDiscountPaise: base.grossBeforeDiscountPaise * sign,
      allocatedCartDiscountPaise: allocatedCartDiscountPaise * sign,
      taxablePaise: taxablePaise * sign,
      cgstPaise: taxes.cgstPaise * sign,
      sgstPaise: taxes.sgstPaise * sign,
      igstPaise: taxes.igstPaise * sign,
      totalPaise:
        (taxablePaise +
          taxes.cgstPaise +
          taxes.sgstPaise +
          taxes.igstPaise) *
        sign,
    }
  })

  return {
    lines: calculatedLines,
    subtotalPaise: bases.reduce(
      (sum, line) => sum + line.grossBeforeDiscountPaise * line.sign,
      0,
    ),
    purchaseSubtotalPaise: bases.reduce(
      (sum, line) =>
        sum + (line.sign > 0 ? line.grossBeforeDiscountPaise : 0),
      0,
    ),
    returnSubtotalPaise: bases.reduce(
      (sum, line) =>
        sum + (line.sign < 0 ? line.grossBeforeDiscountPaise : 0),
      0,
    ),
    lineDiscountPaise: bases.reduce(
      (sum, line) =>
        sum + (line.sign > 0 ? line.lineDiscountPaise : 0),
      0,
    ),
    cartDiscountPaise: appliedCartDiscount,
    taxablePaise: calculatedLines.reduce(
      (sum, line) => sum + line.taxablePaise,
      0,
    ),
    cgstPaise: calculatedLines.reduce(
      (sum, line) => sum + line.cgstPaise,
      0,
    ),
    sgstPaise: calculatedLines.reduce(
      (sum, line) => sum + line.sgstPaise,
      0,
    ),
    igstPaise: calculatedLines.reduce(
      (sum, line) => sum + line.igstPaise,
      0,
    ),
    totalPaise: calculatedLines.reduce(
      (sum, line) => sum + line.totalPaise,
      0,
    ),
  }
}

export const formatInr = (paise: number) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
  }).format(paise / 100)

export const rupeesToPaise = (value: string | number) =>
  clampMoney(Number(value) * 100)
