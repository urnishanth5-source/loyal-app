import { afterEach, describe, expect, it, vi } from 'vitest'
import { cashfreeBilling, checkoutEnabled, registerCashfreeRoutes, sandboxCheckoutAllowed } from './cashfree_billing'
import { verifiedPayment, verifyWebhookSignature } from './cashfree_verification'
import { resolveSubscriptionAccess } from './subscription_access'

const env:Record<string,string>={ SUPABASE_URL:'https://idkjzmtcqhruydkssuai.supabase.co',CASHFREE_ENV:'sandbox',
  CASHFREE_CHECKOUT_ENABLED:'true',CASHFREE_CLIENT_ID:'test',CASHFREE_CLIENT_SECRET:'test' }
vi.stubGlobal('Deno',{ env:{ get:(key:string)=>env[key] } })
afterEach(()=>vi.restoreAllMocks())
const merchant='pkcf_'+'a'.repeat(32)
const checkout={ kind:'subscription' as const,merchant_id:merchant,amount_paise:29900 }
const entity={ subscription_id:merchant,cf_subscription_id:'123',plan_details:{ plan_type:'PERIODIC',plan_currency:'INR',
  plan_interval_type:'MONTH',plan_intervals:1,plan_recurring_amount:299 } }
const payment={ subscription_id:merchant,cf_subscription_id:'123',cf_payment_id:'456',payment_status:'SUCCESS',payment_type:'CHARGE',
  payment_amount:299,payment_schedule_date:'2026-12-29' }
describe('Cashfree billing verification',()=>{
  it('rejects mandate authorization, pending charges, wrong amounts and other subscriptions',()=>{
    expect(verifiedPayment(checkout,entity,{ ...payment,payment_type:'AUTH' })).toBeNull()
    expect(verifiedPayment(checkout,entity,{ ...payment,payment_status:'PENDING' })).toBeNull()
    expect(()=>verifiedPayment(checkout,entity,{ ...payment,payment_amount:1 })).toThrow()
    expect(()=>verifiedPayment(checkout,entity,{ ...payment,subscription_id:'another' })).toThrow()
    expect(verifiedPayment(checkout,entity,payment)?.id).toBe('subscription:456')
  })
  it('requires a valid unexpired Cashfree paid period and uses current plan entitlements',()=>{
    const sub={ payment_required:true,cashfree_billing:true,status:'active',current_period_end:'2027-01-01T00:00:00Z',
      subscription_tiers:{ entitlements:['loyalty','rfid'],monthly_support_limit:2 } }
    const now=Date.parse('2026-12-29T00:00:00Z')
    expect(resolveSubscriptionAccess(sub,'rfid',now).active).toBe(true)
    expect(resolveSubscriptionAccess(sub,'billing',now).active).toBe(false)
    expect(resolveSubscriptionAccess(sub,'rfid',Date.parse(sub.current_period_end)).active).toBe(false)
    expect(resolveSubscriptionAccess({ ...sub,subscription_tiers:{ entitlements:['billing'],monthly_support_limit:5 } },'billing',now).active).toBe(true)
    expect(resolveSubscriptionAccess(null,'rfid',now,{ featureEntitlements:[] }).active).toBe(false)
  })
  it('limits live-site Sandbox checkout to the configured test phone',()=>{
    expect(checkoutEnabled()).toBe(true)
    const prior=env.SUPABASE_URL
    env.SUPABASE_URL='https://alndspqybhpvejbsnqnk.supabase.co'
    try {
      expect(checkoutEnabled()).toBe(false)
      expect(sandboxCheckoutAllowed('9876543210')).toBe(false)
      env.CASHFREE_SANDBOX_TEST_PHONE='9876543210'
      expect(checkoutEnabled()).toBe(true)
      expect(sandboxCheckoutAllowed('+91 9876543210')).toBe(true)
      expect(sandboxCheckoutAllowed('9876543210')).toBe(true)
      expect(sandboxCheckoutAllowed('9876543211')).toBe(false)
      env.SUPABASE_URL='https://another-project.supabase.co'
      expect(checkoutEnabled()).toBe(false)
    } finally { env.SUPABASE_URL=prior; delete env.CASHFREE_SANDBOX_TEST_PHONE }
  })
  it('does not apply a paid period when provider returns authorization only',async()=>{
    const rpc=vi.fn()
    vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({ ...entity,authorization_details:{ authorization_status:'ACTIVE' } }))
      .mockResolvedValueOnce(Response.json([{ ...payment,payment_type:'AUTH',payment_amount:1 }]))
    const result=await cashfreeBilling(()=>({ rpc })).reconcile({ ...checkout,id:'test',status:'pending',session_id:'session' })
    expect(result.mandateActive).toBe(true);expect(rpc).not.toHaveBeenCalled()
  })
  it('rejects unsigned webhooks and owner calls before reading billing records',async()=>{
    const routes=new Map<string,any>(), db=vi.fn()
    const app={ post:(path:string,handler:any)=>routes.set(path,handler),get:()=>{} }
    registerCashfreeRoutes(app,'/test',{ adminClient:db,authenticatedUser:async()=>null,
      checkRateLimit:async()=>true,requestIdentifier:()=> 'ip' })
    const context={ req:{ arrayBuffer:async()=>new TextEncoder().encode('{}').buffer,header:()=>'',json:async()=>({businessId:9}) },
      json:(body:any,status=200)=>Response.json(body,{status}) }
    expect((await routes.get('/test/payments/cashfree/webhook')(context)).status).toBe(401)
    expect((await routes.get('/test/subscription/checkout')(context)).status).toBe(401)
    expect(db).not.toHaveBeenCalled()
  })
  it('verifies signatures over raw bytes and rejects altered bodies',async()=>{
    const encode=(s:string)=>new TextEncoder().encode(s),timestamp=String(Date.now()),raw='{"payment_amount":299.00}'
    const key=await crypto.subtle.importKey('raw',encode('test'),{name:'HMAC',hash:'SHA-256'},false,['sign'])
    const signature=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC',key,encode(timestamp+raw)))))
    expect(await verifyWebhookSignature(encode(raw),timestamp,signature,'test')).toBe(true)
    expect(await verifyWebhookSignature(encode('{"payment_amount":299}'),timestamp,signature,'test')).toBe(false)
  })
})
