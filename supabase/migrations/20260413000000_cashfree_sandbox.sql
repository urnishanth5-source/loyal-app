alter table public.business_subscriptions
  add column cashfree_sandbox boolean not null default false,
  add constraint cashfree_sandbox_no_live_provider
    check (not cashfree_sandbox or (dodo_subscription_id is null and razorpay_subscription_id is null));

create table public.cashfree_sandbox_checkouts (
  id uuid primary key,
  subscription_id uuid not null references public.business_subscriptions(id),
  tier_price_id uuid not null references public.subscription_tier_prices(id),
  tier_id uuid not null references public.subscription_tiers(id),
  kind text not null check (kind in ('order','subscription')),
  interval text not null check (interval in ('monthly','annual')),
  amount_paise bigint not null check (amount_paise > 0),
  merchant_id text not null unique,
  session_id text,
  status text not null default 'pending' check (status in ('pending','paid','closed')),
  created_at timestamptz not null default now(),
  check (kind <> 'subscription' or interval = 'monthly')
);
create unique index cashfree_sandbox_one_open_checkout on public.cashfree_sandbox_checkouts(subscription_id)
  where status = 'pending' or (status = 'paid' and kind = 'subscription');

create table public.cashfree_sandbox_payments (
  provider_payment_id text primary key,
  checkout_id uuid not null references public.cashfree_sandbox_checkouts(id),
  period_start timestamptz not null,
  period_end timestamptz not null,
  created_at timestamptz not null default now()
);

create table public.cashfree_sandbox_webhooks (
  event_key text primary key,
  checkout_id uuid not null references public.cashfree_sandbox_checkouts(id),
  processed_at timestamptz not null default now()
);

alter table public.cashfree_sandbox_checkouts enable row level security;
alter table public.cashfree_sandbox_payments enable row level security;
alter table public.cashfree_sandbox_webhooks enable row level security;
revoke all on public.cashfree_sandbox_checkouts, public.cashfree_sandbox_payments, public.cashfree_sandbox_webhooks
  from public, anon, authenticated;
grant select on public.cashfree_sandbox_checkouts, public.cashfree_sandbox_webhooks to service_role;
grant update (session_id) on public.cashfree_sandbox_checkouts to service_role;

-- Enrollment is manual and deliberately accepts only a never-billed, code-created account.
create function public.perklyn_allow_cashfree_sandbox_business(p_business bigint)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare s public.business_subscriptions;
begin
  select * into s from public.business_subscriptions where business_id = p_business for update;
  if not found or s.signup_method <> 'code' or s.status <> 'exempt' or s.payment_required
    or s.current_period_end is not null or s.access_override <> 'none'
    or s.dodo_subscription_id is not null or s.razorpay_subscription_id is not null
    or exists (select 1 from public.dodo_checkout_attempts where business_subscription_id = s.id)
    or exists (select 1 from public.business_subscriptions other where other.owner_user_id = s.owner_user_id and other.id <> s.id)
    or not exists (select 1 from public.kv_store_3a123995 where key = 'business:' || p_business and value->>'_ownerId' = s.owner_user_id::text)
  then raise exception 'Only a dedicated, never-billed, code-created business can use Cashfree Sandbox'; end if;
  update public.business_subscriptions set cashfree_sandbox = true, payment_required = true,
    status = 'pending', grace_ends_at = null, updated_at = clock_timestamp() where id = s.id;
  return s.id;
end $$;

-- Shared row lock also closes the race between test enrollment and Dodo checkout creation.
create function public.perklyn_keep_dodo_off_cashfree_sandbox()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare sandbox boolean;
begin
  if new.business_subscription_id is not null then
    select cashfree_sandbox into sandbox from public.business_subscriptions where id = new.business_subscription_id for share;
    if sandbox then raise exception 'Cashfree Sandbox businesses cannot use Dodo checkout'; end if;
  end if;
  return new;
end $$;
create trigger cashfree_sandbox_isolate_dodo before insert or update of business_subscription_id on public.dodo_checkout_attempts
  for each row execute function public.perklyn_keep_dodo_off_cashfree_sandbox();

create function public.perklyn_reserve_cashfree_sandbox(p_business bigint, p_owner uuid, p_price uuid, p_kind text, p_request uuid)
returns public.cashfree_sandbox_checkouts language plpgsql security definer set search_path = public, pg_temp as $$
declare s public.business_subscriptions; p public.subscription_tier_prices; a public.cashfree_sandbox_checkouts;
begin
  select * into s from public.business_subscriptions
    where business_id = p_business and owner_user_id = p_owner and cashfree_sandbox for update;
  if not found or s.access_override = 'force_restricted' or
    not exists (select 1 from public.kv_store_3a123995 where key = 'business:' || p_business and value->>'_ownerId' = p_owner::text) or
    exists (select 1 from public.kv_store_3a123995 where key = 'business-status:' || p_business and value->'paused' = 'true'::jsonb)
  then raise exception 'Cashfree Sandbox is not available for this business'; end if;
  select * into a from public.cashfree_sandbox_checkouts where id = p_request;
  if found then
    if a.subscription_id <> s.id or a.tier_price_id <> p_price or a.kind <> p_kind
      then raise exception 'Request ID is already in use'; end if;
    return a;
  end if;
  if coalesce(s.current_period_end > clock_timestamp(), false) or exists (
    select 1 from public.cashfree_sandbox_checkouts where subscription_id = s.id
      and (status = 'pending' or (kind = 'subscription' and status = 'paid'))
  ) then raise exception 'A paid period, mandate, or unresolved checkout already exists'; end if;

  select prices.* into p from public.subscription_tier_prices prices
    join public.subscription_tiers tiers on tiers.id = prices.tier_id
    where prices.id = p_price and prices.currency = 'INR' and prices.retired_at is null
      and tiers.published and tiers.archived_at is null and prices.published_at <= clock_timestamp();
  if not found or p_kind not in ('order','subscription') or (p_kind = 'subscription' and p.interval <> 'monthly')
    then raise exception 'Choose a published INR price with a supported billing interval'; end if;
  insert into public.cashfree_sandbox_checkouts(id,subscription_id,tier_price_id,tier_id,kind,interval,amount_paise,merchant_id)
  values(p_request,s.id,p.id,p.tier_id,p_kind,p.interval,p.amount_paise,'pkcf_' || replace(p_request::text,'-',''))
  returning * into a;
  return a;
end $$;

create function public.perklyn_apply_cashfree_sandbox(
  p_checkout uuid, p_event text, p_payment text, p_amount bigint, p_start timestamptz, p_close boolean
) returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s public.business_subscriptions; a public.cashfree_sandbox_checkouts; end_at timestamptz; other_checkout uuid;
begin
  select subscriptions.* into s from public.business_subscriptions subscriptions
    join public.cashfree_sandbox_checkouts checkout on checkout.subscription_id = subscriptions.id
    where checkout.id = p_checkout and subscriptions.cashfree_sandbox for update of subscriptions;
  if not found then raise exception 'Cashfree Sandbox checkout is unavailable'; end if;
  select * into strict a from public.cashfree_sandbox_checkouts where id = p_checkout for update;
  if p_event is not null then
    insert into public.cashfree_sandbox_webhooks(event_key,checkout_id) values (p_event,p_checkout) on conflict do nothing;
    if not found then return 'duplicate'; end if;
  end if;
  if p_payment is not null then
    if p_amount is distinct from a.amount_paise or p_start is null
      or p_start < a.created_at - interval '1 day' or p_start > clock_timestamp() + interval '5 minutes'
      then raise exception 'Payment does not match its checkout'; end if;
    select checkout_id into other_checkout from public.cashfree_sandbox_payments where provider_payment_id = p_payment;
    if found and other_checkout <> a.id then raise exception 'Payment is already assigned to another checkout'; end if;
    if not found then
      if a.status = 'closed' or (a.kind = 'order' and a.status = 'paid')
        then raise exception 'Closed or already-paid checkout cannot accept another payment'; end if;
      end_at := ((p_start at time zone 'Asia/Kolkata') +
        case a.interval when 'monthly' then interval '1 month' else interval '1 year' end) at time zone 'Asia/Kolkata';
      insert into public.cashfree_sandbox_payments(provider_payment_id,checkout_id,period_start,period_end)
        values(p_payment,a.id,p_start,end_at);
      update public.cashfree_sandbox_checkouts set status = 'paid' where id = a.id;
      update public.business_subscriptions
        set payment_required = true, tier_id = a.tier_id, tier_price_id = a.tier_price_id,
          interval = a.interval, status = 'active', current_period_start = p_start, current_period_end = end_at,
          grace_ends_at = null, cancel_at_period_end = false, updated_at = clock_timestamp()
        where id = s.id and (current_period_end is null or current_period_end < end_at);
    end if;
  end if;
  if p_close then
    update public.cashfree_sandbox_checkouts set status = 'closed'
      where id = a.id and (kind = 'subscription' or status = 'pending');
  end if;
  return (select status from public.cashfree_sandbox_checkouts where id = a.id);
end $$;

revoke all on function public.perklyn_allow_cashfree_sandbox_business(bigint),
  public.perklyn_keep_dodo_off_cashfree_sandbox(),
  public.perklyn_reserve_cashfree_sandbox(bigint,uuid,uuid,text,uuid),
  public.perklyn_apply_cashfree_sandbox(uuid,text,text,bigint,timestamptz,boolean)
  from public, anon, authenticated;
grant execute on function public.perklyn_reserve_cashfree_sandbox(bigint,uuid,uuid,text,uuid),
  public.perklyn_apply_cashfree_sandbox(uuid,text,text,bigint,timestamptz,boolean) to service_role;
