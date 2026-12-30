export type CashfreeCheckout = {
  attemptId: string
  sessionId: string | null
  kind: 'order' | 'subscription'
  environment: 'sandbox'
}
type SDK = {
  checkout: (options: { paymentSessionId: string; redirectTarget: string }) => Promise<any>
  subscriptionsCheckout: (options: { subsSessionId: string; redirectTarget: string }) => Promise<any>
}
declare global { interface Window { Cashfree?: (options: { mode: 'sandbox' }) => SDK } }
let loading: Promise<void> | undefined
export async function openCashfreeCheckout(checkout: CashfreeCheckout) {
  if (checkout.environment !== 'sandbox' || !checkout.sessionId) throw new Error('Cashfree checkout is unavailable. Check payment status.')
  if (!window.Cashfree) {
    loading ??= new Promise<void>((resolve,reject) => {
      const script=document.createElement('script')
      script.src='https://sdk.cashfree.com/js/v3/cashfree.js'
      script.onload=()=>resolve()
      script.onerror=()=>{ loading=undefined;script.remove();reject(new Error('Unable to load Cashfree checkout. Try again.')) }
      document.head.append(script)
    })
    await loading
  }
  if (!window.Cashfree) throw new Error('Cashfree checkout did not load.')
  const sdk=window.Cashfree({ mode:'sandbox' })
  // Subscription checkout supports redirect only. The server return endpoint handles GET/POST returns.
  const result=await (checkout.kind==='subscription'
    ? sdk.subscriptionsCheckout({ subsSessionId:checkout.sessionId,redirectTarget:'_self' })
    : sdk.checkout({ paymentSessionId:checkout.sessionId,redirectTarget:'_modal' }))
  if (result?.error) throw new Error(result.error.message || 'Checkout closed. Check payment status before trying again.')
}
