alter table public.business_subscriptions drop constraint business_subscriptions_signup_method_check;
alter table public.business_subscriptions
  add constraint business_subscriptions_signup_method_check check (
    signup_method in ('razorpay','dodo','code','grandfathered','admin_converted','cashfree')),
  add column cashfree_billing text check (cashfree_billing in ('order','subscription')),
  add column cashfree_renewing boolean not null default false;

create table public.cashfree_live_checkouts (
  id uuid primary key,
  merchant_id text generated always as ('pkcfl_' || replace(id::text,'-','')) stored unique,
  subscription_id uuid references public.business_subscriptions(id),
  signup jsonb,
  token_hash text unique,
  tier_price_id uuid not null references public.subscription_tier_prices(id),
  tier_id uuid not null references public.subscription_tiers(id),
  amount_paise bigint not null check (amount_paise > 0),
  tax_inclusive boolean not null check (tax_inclusive),
  currency text not null check (currency = 'INR'),
  kind text not null check (kind in ('order','subscription')),
  interval text not null check (interval in ('monthly','annual')),
  session_id text,
  closed boolean not null default false,
  review_required boolean not null default false,
  created_at timestamptz not null default now(),
  check (kind = 'order' or interval = 'monthly'),
  check (subscription_id is not null or (signup is not null and token_hash is not null))
);
create unique index cashfree_live_one_open on public.cashfree_live_checkouts(subscription_id) where not closed;
create unique index cashfree_live_signup_phone on public.cashfree_live_checkouts((signup->>'phone'))
  where subscription_id is null and (not closed or review_required);
create unique index cashfree_live_signup_email on public.cashfree_live_checkouts((signup->>'email'))
  where subscription_id is null and (not closed or review_required);

create table public.cashfree_live_payments (
  provider_payment_id text primary key,
  checkout_id uuid not null references public.cashfree_live_checkouts(id),
  cycle date not null,
  period_start timestamptz not null,
  period_end timestamptz not null,
  unique (checkout_id, cycle)
);
create table public.cashfree_live_webhooks (
  event_key text primary key,
  checkout_id uuid not null references public.cashfree_live_checkouts(id),
  processed_at timestamptz not null default now()
);
-- Subscription refund webhooks identify a payment, but may omit the subscription ID.
create table public.cashfree_live_refund_notices (
  provider_payment_id text not null,
  refund_id text not null,
  received_at timestamptz not null default now(),
  primary key(provider_payment_id, refund_id)
);
alter table public.cashfree_live_checkouts enable row level security;
alter table public.cashfree_live_payments enable row level security;
alter table public.cashfree_live_webhooks enable row level security;
alter table public.cashfree_live_refund_notices enable row level security;
revoke all on public.cashfree_live_checkouts, public.cashfree_live_payments, public.cashfree_live_webhooks, public.cashfree_live_refund_notices
  from public, anon, authenticated;
grant select on public.cashfree_live_checkouts, public.cashfree_live_payments, public.cashfree_live_webhooks to service_role;
grant update (session_id) on public.cashfree_live_checkouts to service_role;
grant select, insert on public.cashfree_live_refund_notices to service_role;

create function public.perklyn_reserve_cashfree_live(p_request uuid, p_owner uuid, p_business bigint,
  p_price uuid, p_kind text, p_signup jsonb, p_token_hash text)
returns public.cashfree_live_checkouts language plpgsql security definer set search_path = public, pg_temp as $$
declare s business_subscriptions; p subscription_tier_prices; a cashfree_live_checkouts;
begin
  if p_signup is not null then
    perform pg_advisory_xact_lock(hashtextextended('cashfree-phone:' || (p_signup->>'phone'), 0));
    perform pg_advisory_xact_lock(hashtextextended('cashfree-email:' || (p_signup->>'email'), 0));
    if exists(select 1 from auth.users where lower(email) = p_signup->>'email')
      or exists(select 1 from kv_store_3a123995 where key = 'login:business:' || (p_signup->>'phone'))
      or exists(select 1 from cashfree_live_checkouts old_a join cashfree_live_payments paid on paid.checkout_id = old_a.id
        where old_a.subscription_id is null and old_a.id <> p_request and
          (old_a.signup->>'phone' = p_signup->>'phone' or old_a.signup->>'email' = p_signup->>'email'))
      or exists(select 1 from pending_business_signups ps left join dodo_checkout_attempts d on d.signup_id = ps.id
        where (ps.phone = p_signup->>'phone' or ps.email = p_signup->>'email') and ps.consumed_user_id is null
        and (d.status in ('creating','pending','paid') or ps.payment_status in ('paid','captured','authenticated')
          or (ps.razorpay_subscription_id is not null and ps.expires_at > now())))
    then raise exception 'This signup cannot start a new payment. If you already paid, contact support.'; end if;
  else
    select * into s from business_subscriptions where business_id = p_business and owner_user_id = p_owner for update;
    if not found or not s.payment_required or s.status = 'exempt' or s.access_override <> 'none'
      or s.razorpay_subscription_id is not null or s.dodo_subscription_id is not null
      or exists(select 1 from cashfree_live_checkouts old_a where old_a.subscription_id = s.id and old_a.review_required)
      or coalesce(s.current_period_end > now(), false) or coalesce(s.grace_ends_at > now(),false)
      or (s.cashfree_billing is null and s.status in ('active','authenticated','cancel_at_period_end'))
      or not exists (select 1 from kv_store_3a123995 where key = 'business:' || p_business and value->>'_ownerId' = p_owner::text)
      or exists (select 1 from kv_store_3a123995 where key = 'business-status:' || p_business and value->'paused' = 'true'::jsonb)
      or exists (select 1 from dodo_checkout_attempts where business_subscription_id = s.id and status in ('creating','pending','paid'))
    then raise exception 'This business is not eligible for a new payment. Contact support if you have already paid.'; end if;
  end if;
  select * into a from cashfree_live_checkouts where id = p_request;
  if found then
    if a.subscription_id is distinct from s.id or a.token_hash is distinct from p_token_hash
      or a.tier_price_id <> p_price or a.kind <> p_kind or a.signup is distinct from p_signup
    then raise exception 'This request belongs to another checkout.'; end if;
    return a;
  end if;
  select prices.* into p from subscription_tier_prices prices
    join subscription_tiers t on t.id = prices.tier_id
    where prices.id = p_price and prices.currency = 'INR' and prices.retired_at is null
      and prices.tax_inclusive and prices.published_at <= now() and t.published and t.archived_at is null
      and prices.amount_paise = case prices.interval when 'monthly' then t.draft_monthly_paise when 'annual' then t.draft_annual_paise end
      for share of prices, t;
  if not found or p_kind not in ('order','subscription') or (p_kind = 'subscription' and p.interval <> 'monthly')
    then raise exception 'Choose an available INR plan and payment option.'; end if;
  insert into cashfree_live_checkouts(id,subscription_id,signup,token_hash,tier_price_id,tier_id,amount_paise,tax_inclusive,currency,kind,interval)
    values(p_request,s.id,p_signup,p_token_hash,p.id,p.tier_id,p.amount_paise,p.tax_inclusive,p.currency,p_kind,p.interval)
    returning * into a;
  return a;
end $$;

-- These facts only come from server-to-server verification. All rows for one checkout serialize.
create function public.perklyn_apply_cashfree_live(p_checkout uuid, p_event text, p_payment text,
  p_amount bigint, p_start timestamptz, p_schedule timestamptz, p_close boolean, p_review boolean)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare a cashfree_live_checkouts; s business_subscriptions; old_checkout uuid; end_at timestamptz; cycle_date date;
begin
  select * into strict a from cashfree_live_checkouts where id = p_checkout for update;
  if p_event is not null then
    insert into cashfree_live_webhooks(event_key,checkout_id) values(p_event,a.id) on conflict do nothing;
    if not found then return; end if;
  end if;
  if p_review then
    update cashfree_live_checkouts set review_required = true where id = a.id;
    return;
  end if;
  if p_payment is not null and not a.review_required then
    if p_amount is distinct from a.amount_paise or p_start is null or p_start < a.created_at - interval '5 minutes'
      or p_start > now() + interval '5 minutes' or (a.kind = 'subscription' and
        (p_schedule is null or p_schedule < a.created_at + interval '23 hours' or p_schedule > now() + interval '5 minutes'))
    then raise exception 'Payment does not match its stored checkout'; end if;
    select checkout_id into old_checkout from cashfree_live_payments where provider_payment_id = p_payment;
    if found and old_checkout <> a.id then raise exception 'Payment is already assigned'; end if;
    if not found then
      if a.subscription_id is not null then
        select * into strict s from business_subscriptions where id = a.subscription_id for update;
        if not s.payment_required or s.dodo_subscription_id is not null
          or s.razorpay_subscription_id is not null or exists (select 1 from cashfree_live_checkouts newer
            where newer.subscription_id = s.id and newer.created_at > a.created_at)
        then
          update cashfree_live_checkouts set review_required = true where id = a.id;
          return;
        end if;
      end if;
      cycle_date := case a.kind when 'order' then date '1970-01-01'
        else date_trunc('month',p_schedule at time zone 'Asia/Kolkata')::date end;
      if exists(select 1 from cashfree_live_payments where checkout_id = a.id and cycle = cycle_date) then
        update cashfree_live_checkouts set review_required = true where id = a.id;
        return;
      end if;
      end_at := ((coalesce(p_schedule,p_start) at time zone 'Asia/Kolkata') +
        case a.interval when 'monthly' then interval '1 month' else interval '1 year' end) at time zone 'Asia/Kolkata';
      insert into cashfree_live_payments(provider_payment_id,checkout_id,cycle,period_start,period_end)
        values(p_payment,a.id,cycle_date,greatest(p_start,p_schedule),end_at);
      if a.subscription_id is not null then
        update business_subscriptions set cashfree_billing = a.kind, cashfree_renewing = a.kind = 'subscription' and not (a.closed or p_close),
          status = 'active', tier_id = a.tier_id, tier_price_id = a.tier_price_id, interval = a.interval,
          current_period_start = greatest(p_start,p_schedule), current_period_end = end_at, grace_ends_at = null, pending_tier_price_id = null,
          cancel_at_period_end = a.kind = 'subscription' and (a.closed or p_close), updated_at = now()
          where id = a.subscription_id and (current_period_end is null or current_period_end < end_at);
      end if;
    end if;
  end if;
  if p_close or (a.kind = 'order' and p_payment is not null and a.subscription_id is not null) then
    update cashfree_live_checkouts set closed = true where id = a.id;
    if a.kind = 'subscription' and a.subscription_id is not null and
      not exists(select 1 from cashfree_live_checkouts newer where newer.subscription_id = a.subscription_id and newer.created_at > a.created_at)
    then
      update business_subscriptions set cashfree_renewing = false, cancel_at_period_end = true, updated_at = now()
        where id = a.subscription_id and cashfree_billing = 'subscription';
    end if;
  end if;
end $$;

create function public.perklyn_cashfree_signup_identity(p_signup uuid)
returns uuid language sql security definer set search_path = public, pg_temp as $$
  select id from auth.users where raw_app_meta_data->>'perklyn_cashfree_signup' = p_signup::text limit 1
$$;

create function public.perklyn_complete_cashfree_signup(p_checkout uuid,p_user uuid,p_device_key text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare a cashfree_live_checkouts; paid cashfree_live_payments; sid uuid; accounts jsonb; phone_key text;
begin
  select * into strict a from cashfree_live_checkouts where id = p_checkout for update;
  if a.signup is null or p_user is distinct from perklyn_cashfree_signup_identity(a.id)
    or p_device_key <> 'signup-device:' || (a.signup->>'device') then raise exception 'Signup identity does not match'; end if;
  if a.subscription_id is not null then return; end if;
  select * into paid from cashfree_live_payments where checkout_id = a.id order by period_end desc limit 1;
  if not found or a.review_required or paid.period_end <= now() then raise exception 'A verified current payment is required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_device_key, 0));
  phone_key := 'login:business:' || (a.signup->>'phone');
  select coalesce(value->'accountIds','[]'::jsonb) into accounts from kv_store_3a123995 where key = p_device_key;
  accounts := coalesce(accounts,'[]'::jsonb);
  if jsonb_array_length(accounts) >= 5 then raise exception 'Device account limit reached'; end if;
  accounts := accounts || to_jsonb(p_user);
  insert into business_subscriptions(owner_user_id,signup_method,payment_required,tier_id,tier_price_id,interval,
    status,current_period_start,current_period_end,cashfree_billing,cashfree_renewing,cancel_at_period_end)
  values(p_user,'cashfree',true,a.tier_id,a.tier_price_id,a.interval,'active',paid.period_start,paid.period_end,a.kind,
    a.kind = 'subscription' and not a.closed,a.kind = 'subscription' and a.closed) returning id into sid;
  insert into kv_store_3a123995(key,value) values
    ('profile:' || p_user, jsonb_build_object('id',p_user,'role','business','name',a.signup->>'name',
      'phone',a.signup->>'phone','email',a.signup->>'email','businessName',a.signup->>'businessName',
      'signupMethod','cashfree','createdAt',now())),
    (phone_key,jsonb_build_object('email',a.signup->>'email','userId',p_user));
  insert into kv_store_3a123995(key,value) values(p_device_key,
    jsonb_build_object('accountIds',accounts,'count',jsonb_array_length(accounts),'updatedAt',now()))
    on conflict (key) do update set value = excluded.value;
  update cashfree_live_checkouts set subscription_id = sid, closed = closed or kind = 'order' where id = a.id;
end $$;

revoke all on function public.perklyn_reserve_cashfree_live(uuid,uuid,bigint,uuid,text,jsonb,text),
  public.perklyn_apply_cashfree_live(uuid,text,text,bigint,timestamptz,timestamptz,boolean,boolean),
  public.perklyn_cashfree_signup_identity(uuid),public.perklyn_complete_cashfree_signup(uuid,uuid,text)
  from public, anon, authenticated;
grant execute on function public.perklyn_reserve_cashfree_live(uuid,uuid,bigint,uuid,text,jsonb,text),
  public.perklyn_apply_cashfree_live(uuid,text,text,bigint,timestamptz,timestamptz,boolean,boolean),
  public.perklyn_cashfree_signup_identity(uuid),public.perklyn_complete_cashfree_signup(uuid,uuid,text) to service_role;
