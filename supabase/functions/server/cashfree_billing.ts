import { billingSiteOrigin, isMainSupabaseUrl, isStagingSupabaseUrl } from './staging_target.ts'
import { verifiedPayment, verifyWebhookSignature } from './cashfree_verification.ts'
import { requireSignupOtp, signupOtpIdentity } from './signup_otp.ts'

export const checkoutEnabled = () => !!billingSiteOrigin(Deno.env.get('SUPABASE_URL')) &&
  (!isMainSupabaseUrl(Deno.env.get('SUPABASE_URL')) || /^\d{10}$/.test(sandboxTestPhone())) &&
  Deno.env.get('CASHFREE_ENV') === 'sandbox' && Deno.env.get('CASHFREE_CHECKOUT_ENABLED') === 'true' &&
  !!Deno.env.get('CASHFREE_CLIENT_ID') && !!Deno.env.get('CASHFREE_CLIENT_SECRET')
const localPhone = (phone: string) => phone.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '')
const sandboxTestPhone = () => localPhone(Deno.env.get('CASHFREE_SANDBOX_TEST_PHONE') ?? '')
export const sandboxCheckoutAllowed = (phone: string) =>
  isStagingSupabaseUrl(Deno.env.get('SUPABASE_URL')) ||
  (isMainSupabaseUrl(Deno.env.get('SUPABASE_URL')) && /^\d{10}$/.test(sandboxTestPhone()) &&
    localPhone(phone) === sandboxTestPhone())
export async function cashfreeRequest(path: string, body?: any, id?: string) {
  if (!checkoutEnabled()) throw new Error('Cashfree Sandbox checkout is not configured.')
  const response = await fetch(`https://sandbox.cashfree.com/pg${path}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', 'x-api-version': '2026-01-01',
      'x-client-id': Deno.env.get('CASHFREE_CLIENT_ID')!, 'x-client-secret': Deno.env.get('CASHFREE_CLIENT_SECRET')!,
      ...(id ? { 'x-idempotency-key': id } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) throw new Error(`Cashfree request failed (${response.status}). Resume the same checkout or contact support.`)
  return response.json()
}
export function cashfreeBilling(db: () => any) {
  const checked = (result: any): any => { if (result.error) throw new Error('Unable to update billing records. Apply the Cashfree migration and retry.'); return result.data }
  const attempt = async (column: string, value: string) => checked(await db().from('cashfree_checkout_attempts').select('*').eq(column, value).maybeSingle())
  const dto = (a: any) => ({ attemptId: a.id, sessionId: a.session_id, kind: a.kind, environment: 'sandbox' })
  const path = (a: any) => `${a.kind === 'order' ? '/orders/' : '/subscriptions/'}${a.merchant_id}`
  const start = async (args: any, customer: any) => {
    const a = checked(await db().rpc('perklyn_reserve_cashfree', args))
    if (a.session_id || a.status !== 'pending') return dto(a)
    if (Date.now() - Date.parse(a.created_at) > 3600000) throw new Error('Checkout creation needs reconciliation. Contact support before starting again.')
    const amount = Number(a.amount_paise) / 100
    const expiry = new Date(Date.parse(a.created_at) + 2 * 3600000).toISOString()
    const returnUrl = `${Deno.env.get('SUPABASE_URL')}/functions/v1/make-server-3a123995/payments/cashfree/return?flow=${a.signup_id ? 'signup' : 'subscription'}`
    const response = a.kind === 'order' ? await cashfreeRequest('/orders', {
      order_id: a.merchant_id, order_amount: amount, order_currency: 'INR',
      customer_details: { ...customer, customer_id: a.signup_id ?? a.business_subscription_id }, order_expiry_time: expiry,
      order_meta: { return_url: returnUrl, notify_url: `${Deno.env.get('SUPABASE_URL')}/functions/v1/cashfree-webhook` },
    }, a.id) : await cashfreeRequest('/subscriptions', {
      subscription_id: a.merchant_id, customer_details: customer,
      plan_details: { plan_name: 'Perklyn monthly', plan_type: 'PERIODIC', plan_currency: 'INR',
        plan_amount: amount, plan_max_amount: amount, plan_intervals: 1, plan_interval_type: 'MONTH' },
      authorization_details: { authorization_amount: 1, authorization_amount_refund: true, payment_methods: ['upi','card'] },
      subscription_meta: { return_url: returnUrl, session_id_expiry: expiry },
      subscription_first_charge_time: new Date(Date.parse(a.created_at) + 2 * 86400000).toISOString(),
    }, a.id)
    if ((a.kind === 'order' ? response.order_id : response.subscription_id) !== a.merchant_id) throw new Error('Unexpected Cashfree checkout response.')
    const session = a.kind === 'order' ? response.payment_session_id : response.subscription_session_id
    if (typeof session !== 'string' || !session) throw new Error('Cashfree session was not returned. Retry the same checkout.')
    checked(await db().from('cashfree_checkout_attempts').update({ session_id: session }).eq('id', a.id))
    return dto({ ...a, session_id: session })
  }
  const reconcile = async (a: any) => {
    const entity = await cashfreeRequest(path(a))
    if ((a.kind === 'order' ? entity.order_id : entity.subscription_id) !== a.merchant_id) throw new Error('Cashfree checkout mismatch.')
    const closed = a.kind === 'order' ? ['EXPIRED','TERMINATED'].includes(entity.order_status)
      : ['CANCELLED','CUSTOMER_CANCELLED','COMPLETED','EXPIRED','LINK_EXPIRED'].includes(entity.subscription_status)
    let status = a.status
    if (a.kind !== 'order' || entity.order_status === 'PAID') {
      const payments = await cashfreeRequest(`${path(a)}/payments`)
      if (!Array.isArray(payments)) throw new Error('Unexpected Cashfree payment response.')
      const verified = payments.map((p: any) => verifiedPayment(a, entity, p)).filter(Boolean).sort((x: any,y: any) => x.start.localeCompare(y.start))
      if (a.kind === 'order' && verified.length !== 1) throw new Error('Cashfree has not verified the captured payment.')
      for (const p of verified) status = checked(await db().rpc('perklyn_apply_cashfree', {
        p_checkout: a.id, p_payment: p.id, p_amount: p.amount, p_start: p.start, p_close: false,
      }))
    }
    if (closed) status = checked(await db().rpc('perklyn_apply_cashfree', {
      p_checkout: a.id, p_payment: null, p_amount: null, p_start: null, p_close: true,
    }))
    return { status, mandateActive: entity.authorization_details?.authorization_status === 'ACTIVE', checkout: dto(a) }
  }
  return { checked, attempt, dto, start, reconcile, path }
}

export function registerCashfreeRoutes(app: any, prefix: string, deps: any) {
  const { adminClient: db, authenticatedUser, authenticatedAdmin, kv, ownerSubscription, effectiveSubscriptionAccess,
    subscriptionResponse, checkRateLimit, deviceIdentifier, normalizePhone, requestIdentifier, cleanText,
    validUuid, hashText, loadTierPrice, background, sendWelcomeEmail } = deps
  const cf = cashfreeBilling(db)
  const paymentReturn = (c: any) => {
    const origin = billingSiteOrigin(Deno.env.get('SUPABASE_URL'))
    return origin ? c.redirect(`${origin}/?cashfree_return=${c.req.query('flow') === 'signup' ? 'signup' : 'subscription'}`,303)
      : c.json({ error: 'Checkout return is unavailable.' },404)
  }
  app.get(`${prefix}/payments/cashfree/return`,paymentReturn)
  app.post(`${prefix}/payments/cashfree/return`,paymentReturn)
  const report = (c: any, e: any) => c.json({ error: e instanceof Error ? e.message : 'Unable to update Cashfree billing.' }, e?.status ?? 400)
  const owned = async (c: any, id: any) => {
    const user = await authenticatedUser(c)
    if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401 })
    const businessId = Number(id)
    const merchant = Number.isSafeInteger(businessId) && businessId > 0 ? await kv.get(`business:${businessId}`) : null
    if (merchant?._ownerId !== user.id) throw Object.assign(new Error('Business not found.'), { status: 404 })
    return { user, merchant, businessId, subscription: await ownerSubscription(user.id,businessId) }
  }
  const limited = async (c: any, key: string) => {
    if (!(await checkRateLimit('cashfree-api', key, 20, 60000))) throw Object.assign(new Error('Try again shortly.'),{ status: 429 })
  }
  const pendingByToken = async (token: any) => {
    if (typeof token !== 'string' || !/^[a-f0-9-]{72,80}$/.test(token)) throw new Error('Pending signup not found.')
    const pending = cf.checked(await db().from('pending_business_signups').select('*').eq('token_hash',await hashText(token)).maybeSingle())
    if (!pending) throw new Error('Pending signup not found.')
    return pending
  }
  const customer = (name: string,email: string,phone: string) => {
    const local = normalizePhone(phone).replace(/^91(?=\d{10}$)/,'')
    if (!/^\d{10}$/.test(local) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Cashfree requires an email and an Indian mobile number.')
    return { customer_name: name, customer_email: email, customer_phone: local }
  }
  app.post(`${prefix}/business-signup/preflight`,async (c: any) => {
    try {
      await limited(c,requestIdentifier(c))
      if (!checkoutEnabled()) return c.json({ error: 'Cashfree Sandbox is not configured.' },503)
      const input = await c.req.json()
      const token = input.token
      if (typeof token !== 'string' || !/^[a-f0-9-]{72,80}$/.test(token)) throw new Error('A signup request token is required.')
      const price = await loadTierPrice(input.tierPriceId)
      const phone = normalizePhone(String(input.phone ?? ''))
      if (!sandboxCheckoutAllowed(phone)) throw Object.assign(new Error('Sandbox checkout is available only to the test account.'), { status: 403 })
      const email = String(input.email ?? '').trim().toLowerCase()
      const name = cleanText(input.name,120), businessName = cleanText(input.businessName,160)
      if (!name || !businessName || !deviceIdentifier(c) || await kv.get(`login:business:${phone}`)) throw new Error('Complete signup details or sign in to your existing account.')
      const details = customer(name,email,phone)
      const tokenHash = await hashText(token)
      let pending = cf.checked(await db().from('pending_business_signups').select('*').eq('token_hash',tokenHash).maybeSingle())
      if (!pending) {
        const inserted = await db().from('pending_business_signups').insert({ token_hash:tokenHash,owner_name:name,business_name:businessName,
          phone,email,tier_price_id:price.id,expires_at:new Date(Date.now()+86400000).toISOString() }).select('*').single()
        pending = inserted.error?.code === '23505'
          ? cf.checked(await db().from('pending_business_signups').select('*').eq('token_hash',tokenHash).single()) : cf.checked(inserted)
      }
      if (pending.phone!==phone || pending.email!==email || pending.tier_price_id!==price.id || pending.owner_name!==name || pending.business_name!==businessName)
        throw new Error('Resume the existing signup using the original details.')
      return c.json({ ...await cf.start({ p_id:pending.id,p_signup:pending.id,p_business:null,p_owner:null,p_price:price.id },details),token })
    } catch(e) { return report(c,e) }
  })
  app.post(`${prefix}/business-signup/status`,async (c: any) => {
    try {
      await limited(c,requestIdentifier(c))
      const pending = await pendingByToken((await c.req.json()).token)
      if (pending.consumed_user_id) return c.json({ status:'consumed' })
      let a = await cf.attempt('signup_id',pending.id)
      if (!a || !a.session_id) {
        await cf.start({ p_id:pending.id,p_signup:pending.id,p_business:null,p_owner:null,p_price:pending.tier_price_id },customer(pending.owner_name,pending.email,pending.phone))
        a = await cf.attempt('signup_id',pending.id)
      }
      const state = await cf.reconcile(a)
      const paid = cf.checked(await db().from('cashfree_payments').select('provider_payment_id').eq('checkout_id',a.id).limit(1))
      return c.json({ ...state,status:paid.length ? 'paid' : state.status==='closed' ? 'failed' : 'pending',
        ...(paid.length ? { ownerName:pending.owner_name,businessName:pending.business_name,email:pending.email,phone:pending.phone } : {}) })
    } catch(e) { return report(c,e) }
  })
  app.post(`${prefix}/business-signup/complete`,async (c: any) => {
    try {
      await limited(c,requestIdentifier(c))
      const input=await c.req.json(), pending=await pendingByToken(input.token)
      if (pending.consumed_user_id) return c.json({ completed:true })
      if (typeof input.password!=='string' || input.password.length<10 || input.password.length>128) throw new Error('Use a password of 10 to 128 characters.')
      const a=await cf.attempt('signup_id',pending.id)
      if (!a) throw new Error('Checkout not found.')
      await cf.reconcile(a)
      const paid=cf.checked(await db().from('cashfree_payments').select('period_end').eq('checkout_id',a.id).order('period_end',{ ascending:false }).limit(1))
      if (!paid[0] || Date.parse(paid[0].period_end)<=Date.now()) throw new Error('The first subscription charge has not been confirmed. Check payment status again after the scheduled debit.')
      const device=deviceIdentifier(c)
      if (!device) throw new Error('Device verification is required.')
      let userId=cf.checked(await db().rpc('perklyn_cashfree_signup_identity',{ p_signup:pending.id }))
      if (!userId) {
        await requireSignupOtp(db(),signupOtpIdentity('business',pending.phone,pending.email,device),input.emailChallengeId,input.emailCode)
        const result=await db().auth.admin.createUser({ email:pending.email,password:input.password,email_confirm:true,
          app_metadata:{ perklyn_cashfree_signup:pending.id },user_metadata:{ role:'business',name:pending.owner_name,phone:pending.phone,businessName:pending.business_name,signupMethod:'cashfree' } })
        userId=result.data?.user?.id ?? cf.checked(await db().rpc('perklyn_cashfree_signup_identity',{ p_signup:pending.id }))
      }
      if (!userId) throw new Error('Account setup needs review. Contact support with your Cashfree receipt before paying again.')
      cf.checked(await db().rpc('perklyn_complete_cashfree_signup',{ p_signup:pending.id,p_user:userId,p_device_key:`signup-device:${await hashText(device)}` }))
      background(sendWelcomeEmail({ userId,name:pending.owner_name,email:pending.email,role:'business' }))
      return c.json({ completed:true },201)
    } catch(e) { return report(c,e) }
  })
  app.post(`${prefix}/subscription/checkout`,async (c: any) => {
    try {
      const input=await c.req.json(), account=await owned(c,input.businessId)
      await limited(c,account.user.id)
      const price=await loadTierPrice(input.tierPriceId)
      const profile=await kv.get(`profile:${account.user.id}`)
      if (!sandboxCheckoutAllowed(normalizePhone(String(profile?.phone ?? ''))))
        throw Object.assign(new Error('Sandbox checkout is available only to the test account.'), { status: 403 })
      return c.json(await cf.start({ p_id:crypto.randomUUID(),p_business:account.businessId,p_owner:account.user.id,p_signup:null,p_price:price.id },
        customer(profile?.name||account.merchant.name,account.user.email??'',profile?.phone??'')))
    } catch(e) { return report(c,e) }
  })
  app.post(`${prefix}/subscription/checkout/confirm`,async (c: any) => {
    try {
      const input=await c.req.json(),account=await owned(c,input.businessId)
      await limited(c,account.user.id)
      if (!validUuid(input.attemptId)) throw new Error('Checkout not found.')
      const a=await cf.attempt('id',input.attemptId)
      if (!a || a.business_subscription_id!==account.subscription?.id) throw new Error('Checkout not found.')
      const state=await cf.reconcile(a)
      return c.json({ ...state,status:state.status==='closed'?'failed':state.status,
        subscription:subscriptionResponse(await effectiveSubscriptionAccess(account.businessId)) })
    } catch(e) { return report(c,e) }
  })
  app.post(`${prefix}/subscription/cancel`,async (c: any) => {
    try {
      const account=await owned(c,(await c.req.json()).businessId)
      await limited(c,account.user.id)
      const rows=cf.checked(await db().from('cashfree_checkout_attempts').select('*').eq('business_subscription_id',account.subscription?.id).eq('kind','subscription').neq('status','closed').limit(1))
      if (!rows[0]) throw new Error('No active monthly Cashfree mandate was found.')
      await cashfreeRequest(`${cf.path(rows[0])}/manage`,{ subscription_id:rows[0].merchant_id,action:'CANCEL' },rows[0].id)
      const state = await cf.reconcile(rows[0])
      if (state.status !== 'closed') throw new Error('Cashfree has not confirmed mandate cancellation. Check again shortly.')
      return c.json({ cancelledAtPeriodEnd:true })
    } catch(e) { return report(c,e) }
  })
  app.post(`${prefix}/payments/cashfree/webhook`,async (c: any) => {
    try {
      if (!checkoutEnabled()) return c.json({ error:'Webhook not configured.' },503)
      const raw=new Uint8Array(await c.req.arrayBuffer())
      if (raw.length>128000) return c.json({ error:'Payload too large.' },413)
      if (!await verifyWebhookSignature(raw,c.req.header('x-webhook-timestamp')??'',c.req.header('x-webhook-signature')??'',Deno.env.get('CASHFREE_CLIENT_SECRET')!))
        return c.json({ error:'Invalid signature.' },401)
      const event=JSON.parse(new TextDecoder().decode(raw)),data=event.data??{}
      const id=data.order?.order_id??data.subscription_id??data.subscription_details?.subscription_id
      if (!/^pkcf_[a-f0-9]{32}$/.test(id??'')) return c.json({ ignored:true })
      const a=await cf.attempt('merchant_id',id)
      if (a) await cf.reconcile(a)
      return c.json({ received:true })
    } catch { return c.json({ error:'Webhook could not be reconciled. Retry required.' },503) }
  })
  app.get(`${prefix}/admin/cashfree-status`,async (c: any) => {
    if (!await authenticatedAdmin(c)) return c.json({ error:'Admin session expired.' },401)
    return c.json({ connected:checkoutEnabled(),mode:'sandbox',checkoutEnabled:checkoutEnabled(),
      error:checkoutEnabled()?'':'Set Cashfree Sandbox credentials, a test phone for the main site, and enable checkout in Supabase.' })
  })
}
