import { formatInr } from "./calculations"

export const payLaterUpdateMessage =
  "Pay Later setup is incomplete. Ask the owner to apply the Pay Later database migrations and redeploy the Supabase Edge Function, then retry."

export function verifyPayLaterQuote(
  result: { splitPayLaterReady?: boolean; quote?: { totalPaise: number } },
  checkoutTotalPaise: number,
) {
  if (result.splitPayLaterReady !== true) throw new Error(payLaterUpdateMessage)
  const quotedTotal = result.quote?.totalPaise
  if (typeof quotedTotal !== "number" || !Number.isSafeInteger(quotedTotal))
    throw new Error("Could not verify this bill total. Refresh Billing / POS and try again.")
  if (quotedTotal !== checkoutTotalPaise)
    throw new Error(`The bill wasn't created. Checkout shows ${formatInr(checkoutTotalPaise)}, but the server calculated ${formatInr(quotedTotal)}. Review the bill and payment before retrying.`)
}
