-- Cashfree Sandbox cutover. Existing business access and payment history are preserved.
alter table public.business_subscriptions drop constraint business_subscriptions_signup_method_check;
alter table public.business_subscriptions add constraint business_subscriptions_signup_method_check
  check (signup_method in ('razorpay','dodo','cashfree','code','grandfathered','admin_converted'));
alter table public.business_subscriptions add column cashfree_billing boolean not null default false;

create table public.cashfree_checkout_attempts (
  id uuid primary key default gen_random_uuid(),
  signup_id uuid unique references public.pending_business_signups(id),
  business_subscription_id uuid references public.business_subscriptions(id),
  tier_price_id uuid not null references public.subscription_tier_prices(id),
  kind text not null check (kind in ('order','subscription')),
  merchant_id text not null unique,
  amount_paise bigint not null check (amount_paise > 0),
  interval text not null check (interval in ('monthly','annual')),
  session_id text,
  status text not null default 'pending' check (status in ('pending','paid','closed','consumed')),
  created_at timestamptz not null default now(),
  check (num_nonnulls(signup_id,business_subscription_id) = 1)
);
create unique index cashfree_business_open_attempt on public.cashfree_checkout_attempts(business_subscription_id)
  where status in ('pending','paid') or (kind = 'subscription' and status = 'consumed');
create table public.cashfree_payments (
  provider_payment_id text primary key,
  checkout_id uuid not null references public.cashfree_checkout_attempts(id),
  period_start timestamptz not null,
  period_end timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.cashfree_checkout_attempts enable row level security;
alter table public.cashfree_payments enable row level security;
revoke all on public.cashfree_checkout_attempts, public.cashfree_payments from public,anon,authenticated;
grant select,insert,update on public.cashfree_checkout_attempts to service_role;
grant select on public.cashfree_payments to service_role;

-- Saving an offer creates immutable prices. Previously purchased rates remain on their records.
create function public.perklyn_publish_cashfree_plan(p_slug text,p_monthly bigint,p_annual bigint,p_support integer,p_features jsonb)
returns public.subscription_tiers language plpgsql security definer set search_path=public,pg_temp as $$
declare t subscription_tiers; price subscription_tier_prices; frequency text; amount bigint;
begin
  if p_slug not in ('starter','pro','max') or p_monthly not between 100 and 100000000
    or p_annual not between 100 and 100000000 or p_support not between 0 and 100
    or jsonb_typeof(p_features) <> 'array' then raise exception 'Invalid plan'; end if;
  select * into strict t from subscription_tiers where slug=p_slug for update;
  update subscription_tiers set draft_monthly_paise=p_monthly,draft_annual_paise=p_annual,
    entitlements=p_features,monthly_support_limit=p_support,published=true,updated_at=now() where id=t.id;
  foreach frequency in array array['monthly','annual'] loop
    amount := case frequency when 'monthly' then p_monthly else p_annual end;
    select * into price from subscription_tier_prices where tier_id=t.id and interval=frequency and retired_at is null;
    if not found or price.amount_paise <> amount or price.currency <> 'INR' then
      update subscription_tier_prices set retired_at=now() where tier_id=t.id and interval=frequency and retired_at is null;
      insert into subscription_tier_prices(tier_id,interval,amount_paise,currency,tax_inclusive)
        values(t.id,frequency,amount,'INR',true);
    end if;
  end loop;
  select * into t from subscription_tiers where id=t.id;
  return t;
end $$;

create function public.perklyn_reserve_cashfree(p_id uuid,p_business bigint,p_owner uuid,p_signup uuid,p_price uuid)
returns public.cashfree_checkout_attempts language plpgsql security definer set search_path=public,pg_temp as $$
declare s business_subscriptions; p subscription_tier_prices; a cashfree_checkout_attempts; pending pending_business_signups;
begin
  if p_signup is not null then
    select * into strict pending from pending_business_signups where id=p_signup for update;
    if pending.tier_price_id <> p_price or pending.consumed_user_id is not null then raise exception 'Invalid signup'; end if;
    perform pg_advisory_xact_lock(hashtextextended('cashfree-signup:'||pending.phone,0));
    if exists(select 1 from kv_store_3a123995 where key='login:business:'||pending.phone)
      or exists(select 1 from cashfree_checkout_attempts other join pending_business_signups target on target.id=other.signup_id
        where target.phone=pending.phone and target.id<>p_signup and other.status<>'closed')
      then raise exception 'An account or checkout already exists for this phone. Resume it or contact support'; end if;
    select * into a from cashfree_checkout_attempts where signup_id=p_signup;
  else
    select * into strict s from business_subscriptions where business_id=p_business and owner_user_id=p_owner for update;
    if not s.payment_required or s.cashfree_sandbox or s.access_override='force_restricted'
      or s.dodo_subscription_id is not null or s.razorpay_subscription_id is not null
      or coalesce(s.current_period_end>now(),false)
      or exists(select 1 from kv_store_3a123995 where key='business-status:'||p_business and value->'paused'='true'::jsonb)
      then raise exception 'This business cannot start another subscription'; end if;
    select * into a from cashfree_checkout_attempts where business_subscription_id=s.id
      and (status in ('pending','paid') or (kind='subscription' and status='consumed'));
  end if;
  if a.id is not null then
    if a.tier_price_id <> p_price then raise exception 'Resume the existing checkout before changing plans'; end if;
    return a;
  end if;
  select prices.* into strict p from subscription_tier_prices prices join subscription_tiers t on t.id=prices.tier_id
    where prices.id=p_price and prices.retired_at is null and prices.published_at<=now()
      and prices.currency='INR' and t.published and t.archived_at is null
      and prices.amount_paise=case prices.interval when 'monthly' then t.draft_monthly_paise else t.draft_annual_paise end;
  insert into cashfree_checkout_attempts(id,signup_id,business_subscription_id,tier_price_id,kind,merchant_id,amount_paise,interval)
    values(p_id,p_signup,s.id,p.id,case p.interval when 'monthly' then 'subscription' else 'order' end,
      'pkcf_'||replace(p_id::text,'-',''),p.amount_paise,p.interval) returning * into a;
  return a;
end $$;

create function public.perklyn_apply_cashfree(p_checkout uuid,p_payment text,p_amount bigint,p_start timestamptz,p_close boolean default false)
returns text language plpgsql security definer set search_path=public,pg_temp as $$
declare a cashfree_checkout_attempts; p subscription_tier_prices; existing uuid; ends timestamptz;
begin
  select * into strict a from cashfree_checkout_attempts where id=p_checkout for update;
  if p_payment is not null then
    if p_amount is distinct from a.amount_paise or p_start is null or p_start>a.created_at+interval '50 years'
      or p_start>clock_timestamp()+interval '5 minutes' or p_start<a.created_at-interval '1 day'
      then raise exception 'Payment does not match checkout'; end if;
    select checkout_id into existing from cashfree_payments where provider_payment_id=p_payment;
    if found and existing<>a.id then raise exception 'Payment already assigned'; end if;
    if existing is null then
      if a.status='closed' or (a.kind='order' and a.status in ('paid','consumed')) then raise exception 'Checkout already closed or paid'; end if;
      ends:=((p_start at time zone 'Asia/Kolkata')+case a.interval when 'monthly' then interval '1 month' else interval '1 year' end) at time zone 'Asia/Kolkata';
      insert into cashfree_payments values(p_payment,a.id,p_start,ends,now());
      select * into strict p from subscription_tier_prices where id=a.tier_price_id;
      if a.business_subscription_id is not null then
        update business_subscriptions set cashfree_billing=true,tier_id=p.tier_id,tier_price_id=p.id,interval=p.interval,
          status='active',current_period_start=p_start,current_period_end=ends,grace_ends_at=null,updated_at=now()
          where id=a.business_subscription_id and (current_period_end is null or current_period_end<ends);
      else
        update pending_business_signups set payment_status='paid',paid_at=now(),updated_at=now() where id=a.signup_id;
      end if;
      update cashfree_checkout_attempts set status=case when business_subscription_id is null then 'paid' else 'consumed' end where id=a.id;
    end if;
  end if;
  if p_close then
    update cashfree_checkout_attempts set status='closed' where id=a.id;
    update business_subscriptions set cancel_at_period_end=true,status=case when current_period_end>now() then 'cancel_at_period_end' else 'cancelled' end,
      updated_at=now() where id=a.business_subscription_id and cashfree_billing;
  end if;
  return (select status from cashfree_checkout_attempts where id=a.id);
end $$;

create function public.perklyn_cashfree_signup_identity(p_signup uuid) returns uuid language sql security definer set search_path=public,pg_temp as $$
  select id from auth.users where raw_app_meta_data->>'perklyn_cashfree_signup'=p_signup::text limit 1
$$;
create function public.perklyn_complete_cashfree_signup(p_signup uuid,p_user uuid,p_device_key text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare pending pending_business_signups; a cashfree_checkout_attempts; price subscription_tier_prices; paid cashfree_payments;
  profile jsonb; accounts jsonb; sub uuid; phone_key text;
begin
  if exists(select 1 from pending_business_signups where id=p_signup and consumed_user_id=p_user) then return; end if;
  select * into strict a from cashfree_checkout_attempts where signup_id=p_signup for update;
  select * into strict pending from pending_business_signups where id=p_signup for update;
  if pending.consumed_user_id=p_user then return; end if;
  if pending.consumed_user_id is not null or p_user is distinct from perklyn_cashfree_signup_identity(p_signup)
    or a.status not in ('paid','closed') then raise exception 'Verified payment required'; end if;
  select * into strict paid from cashfree_payments where checkout_id=a.id order by period_end desc limit 1;
  if paid.period_end<=now() then raise exception 'Paid period expired; contact support before paying again'; end if;
  select * into strict price from subscription_tier_prices where id=a.tier_price_id;
  phone_key:='login:business:'||pending.phone;
  perform pg_advisory_xact_lock(hashtextextended(phone_key,0));
  perform pg_advisory_xact_lock(hashtextextended(p_device_key,0));
  if exists(select 1 from kv_store_3a123995 where key=phone_key) then raise exception 'Phone already registered'; end if;
  select value->'accountIds' into accounts from kv_store_3a123995 where key=p_device_key;
  accounts:=coalesce(accounts,'[]'::jsonb);
  if jsonb_array_length(accounts)>=5 then raise exception 'Device account limit reached'; end if;
  accounts:=accounts||to_jsonb(p_user);
  profile:=jsonb_build_object('id',p_user,'role','business','name',pending.owner_name,'phone',pending.phone,
    'email',pending.email,'businessName',pending.business_name,'signupMethod','cashfree','createdAt',now());
  insert into business_subscriptions(owner_user_id,signup_method,payment_required,cashfree_billing,tier_id,tier_price_id,interval,
    status,current_period_start,current_period_end,cancel_at_period_end)
    values(p_user,'cashfree',true,true,price.tier_id,price.id,price.interval,
      case a.status when 'closed' then 'cancel_at_period_end' else 'active' end,paid.period_start,paid.period_end,a.status='closed') returning id into sub;
  update cashfree_checkout_attempts set business_subscription_id=sub,signup_id=null,status=case a.status when 'closed' then 'closed' else 'consumed' end where id=a.id;
  insert into kv_store_3a123995(key,value) values('profile:'||p_user,profile),(phone_key,jsonb_build_object('email',pending.email,'userId',p_user));
  insert into kv_store_3a123995(key,value) values(p_device_key,jsonb_build_object('accountIds',accounts,'updatedAt',now())) on conflict(key) do update set value=excluded.value;
  update pending_business_signups set consumed_user_id=p_user,consumed_at=now(),updated_at=now() where id=p_signup;
end $$;

revoke all on function public.perklyn_publish_cashfree_plan(text,bigint,bigint,integer,jsonb),
  public.perklyn_reserve_cashfree(uuid,bigint,uuid,uuid,uuid),public.perklyn_apply_cashfree(uuid,text,bigint,timestamptz,boolean),
  public.perklyn_cashfree_signup_identity(uuid),public.perklyn_complete_cashfree_signup(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.perklyn_publish_cashfree_plan(text,bigint,bigint,integer,jsonb),
  public.perklyn_reserve_cashfree(uuid,bigint,uuid,uuid,uuid),public.perklyn_apply_cashfree(uuid,text,bigint,timestamptz,boolean),
  public.perklyn_cashfree_signup_identity(uuid),public.perklyn_complete_cashfree_signup(uuid,uuid,text) to service_role;
