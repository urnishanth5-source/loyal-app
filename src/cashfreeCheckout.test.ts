import { afterEach,expect,it,vi } from 'vitest'
import { openCashfreeCheckout } from './cashfreeCheckout'
afterEach(()=>vi.unstubAllGlobals())
it('uses the supported redirect for monthly mandates and modal for annual orders',async()=>{
  const subscriptionsCheckout=vi.fn().mockResolvedValue({}),checkout=vi.fn().mockResolvedValue({})
  vi.stubGlobal('window',{ Cashfree:vi.fn(()=>({ subscriptionsCheckout,checkout })) })
  const session={ attemptId:'test',sessionId:'session',environment:'sandbox' as const }
  await openCashfreeCheckout({ ...session,kind:'subscription' })
  expect(subscriptionsCheckout).toHaveBeenCalledWith({ subsSessionId:'session',redirectTarget:'_self' })
  await openCashfreeCheckout({ ...session,kind:'order' })
  expect(checkout).toHaveBeenCalledWith({ paymentSessionId:'session',redirectTarget:'_modal' })
})
it('rejects missing sessions before opening checkout',async()=>{
  await expect(openCashfreeCheckout({ attemptId:'test',sessionId:null,environment:'sandbox',kind:'order' })).rejects.toThrow()
})
