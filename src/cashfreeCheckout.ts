export type CashfreeKind = "order" | "subscription"
export type CashfreeCheckout = {
  attemptId?: string
  reference?: string
  kind?: CashfreeKind
  sessionId?: string | null
  canResume?: boolean
  status?: "none" | "authorized" | "pending" | "paid" | "consumed" | "failed" | "review"
}
type Result = { error?: unknown } | undefined
type CashfreeSdk = {
  checkout(options: { paymentSessionId: string; redirectTarget: "_self" }): Promise<Result>
  subscriptionsCheckout(options: { subsSessionId: string; redirectTarget: "_self" }): Promise<Result>
}
type CashfreeWindow = Window & { Cashfree?: (options: { mode: "production" }) => CashfreeSdk }
let scriptLoad: Promise<void> | undefined
const sdk = () => {
  const browser = window as CashfreeWindow
  if (browser.Cashfree) return Promise.resolve()
  return scriptLoad ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = "https://sdk.cashfree.com/js/v3/cashfree.js"
    script.async = true
    script.referrerPolicy = "no-referrer"
    const failed = () => {
      clearTimeout(timeout)
      script.remove()
      scriptLoad = undefined
      reject(new Error("Cashfree checkout could not load. Resume the same checkout to try again."))
    }
    const timeout = window.setTimeout(failed, 12_000)
    script.onerror = failed
    script.onload = () => {
      if (!browser.Cashfree) return failed()
      clearTimeout(timeout)
      resolve()
    }
    document.head.append(script)
  })
}

export async function openCashfree(checkout: CashfreeCheckout) {
  if (!checkout.sessionId || !checkout.kind) throw new Error("Cashfree has not issued a session. Check payment status before trying again.")
  await sdk()
  const client = (window as CashfreeWindow).Cashfree!({ mode: "production" })
  const result = checkout.kind === "order"
    ? await client.checkout({ paymentSessionId: checkout.sessionId, redirectTarget: "_self" })
    : await client.subscriptionsCheckout({ subsSessionId: checkout.sessionId, redirectTarget: "_self" })
  if (result?.error) throw new Error("Cashfree checkout could not open. Resume the same checkout to try again.")
}
