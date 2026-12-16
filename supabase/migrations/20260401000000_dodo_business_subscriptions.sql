alter table public.subscription_tier_prices alter column razorpay_plan_id drop not null;
alter table public.pending_business_signups alter column razorpay_subscription_id drop not null;
alter table public.business_subscriptions drop constraint business_subscriptions_signup_method_check;
alter table public.business_subscriptions add constraint business_subscriptions_signup_method_check
  check (signup_method in ('razorpay','dodo','code','grandfathered','admin_converted'));
alter table public.business_subscriptions
  add column dodo_subscription_id text unique,
  add column dodo_customer_id text,
  add column dodo_mode text check (dodo_mode in ('test','live')),
  add column dodo_checked_at timestamptz;

create table public.dodo_subscription_products (
  tier_price_id uuid references public.subscription_tier_prices(id) not null,
  mode text not null check (mode in ('test','live')),
  product_id text not null,
  primary key (tier_price_id, mode),
  unique (mode, product_id)
);

create table public.dodo_checkout_attempts (
  id uuid primary key default gen_random_uuid(),
  mode text not null check (mode in ('test','live')),
  target_key text not null,
  signup_id uuid unique references public.pending_business_signups(id),
  business_subscription_id uuid references public.business_subscriptions(id),
  tier_price_id uuid not null references public.subscription_tier_prices(id),
  product_id text not null,
  session_id text,
  checkout_url text,
  provider_subscription_id text,
  payment_id text,
  status text not null default 'creating' check (status in ('creating','pending','paid','failed','consumed')),
  created_at timestamptz not null default now(),
  checked_at timestamptz,
  check (num_nonnulls(signup_id, business_subscription_id) = 1),
  unique (mode, session_id), unique (mode, payment_id), unique (mode, provider_subscription_id)
);
create unique index dodo_one_open_checkout on public.dodo_checkout_attempts(mode, target_key)
  where status in ('creating','pending','paid');

create table public.dodo_webhook_inbox (
  mode text not null check (mode in ('test','live')),
  event_id text not null,
  event_type text not null,
  provider_subscription_id text,
  payment_id text,
  status text not null default 'received' check (status in ('received','failed','processed')),
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (mode, event_id)
);

alter table public.dodo_subscription_products enable row level security;
alter table public.dodo_subscription_products force row level security;
alter table public.dodo_checkout_attempts enable row level security;
alter table public.dodo_checkout_attempts force row level security;
alter table public.dodo_webhook_inbox enable row level security;
alter table public.dodo_webhook_inbox force row level security;
revoke all on public.dodo_subscription_products, public.dodo_checkout_attempts, public.dodo_webhook_inbox from public, anon, authenticated;
grant select, insert, update, delete on public.dodo_subscription_products, public.dodo_checkout_attempts, public.dodo_webhook_inbox to service_role;

create function public.perklyn_publish_dodo_tier(p_tier uuid, p_mode text, p_products jsonb)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare t subscription_tiers; v record; price uuid; amount bigint;
begin
  select * into strict t from subscription_tiers where id = p_tier for update;
  for v in select * from jsonb_to_recordset(p_products) as x(interval text, cents bigint, product text, tax_inclusive boolean) loop
    amount := case v.interval when 'monthly' then t.draft_monthly_paise when 'annual' then t.draft_annual_paise end;
    if amount is null or amount <> v.cents then raise exception 'Tier changed; review prices and publish again'; end if;
    select id into price from subscription_tier_prices where tier_id = p_tier and interval = v.interval
      and retired_at is null and currency = 'USD' and amount_paise = amount and tax_inclusive = v.tax_inclusive
      and not exists (select 1 from dodo_subscription_products m where m.tier_price_id = subscription_tier_prices.id
        and m.mode = p_mode and m.product_id <> v.product);
    if price is null then
      update subscription_tier_prices set retired_at = now() where tier_id = p_tier and interval = v.interval and retired_at is null;
      insert into subscription_tier_prices(tier_id, interval, amount_paise, currency, tax_inclusive)
        values(p_tier, v.interval, amount, 'USD', v.tax_inclusive) returning id into price;
    end if;
    insert into dodo_subscription_products values(price, p_mode, v.product)
      on conflict (tier_price_id, mode) do nothing;
  end loop;
  update subscription_tier_prices p set retired_at = now() where p.tier_id = p_tier and p.retired_at is null
    and not exists (select 1 from jsonb_to_recordset(p_products) as x(interval text) where x.interval = p.interval);
  update subscription_tiers set published = true, archived_at = null, updated_at = now() where id = p_tier;
end $$;

create function public.perklyn_apply_dodo_snapshot(
  p_mode text, p_event text, p_attempt uuid, p_subscription text, p_payment text,
  p_customer text, p_product text, p_status text, p_start timestamptz, p_end timestamptz,
  p_grace timestamptz, p_cancel boolean, p_checked timestamptz
) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare a dodo_checkout_attempts; s business_subscriptions; p subscription_tier_prices;
begin
  if p_event is not null then
    perform 1 from dodo_webhook_inbox where mode = p_mode and event_id = p_event for update;
    if exists(select 1 from dodo_webhook_inbox where mode = p_mode and event_id = p_event and status = 'processed') then return; end if;
  end if;
  if p_attempt is not null then
    select * into strict a from dodo_checkout_attempts where mode = p_mode and id = p_attempt for update;
    if a.status in ('creating','pending') then
      if a.product_id <> p_product or p_payment is null or p_status not in ('active','cancel_at_period_end') then
        raise exception 'Invalid initial subscription snapshot';
      end if;
      if a.signup_id is not null then
        update pending_business_signups set payment_status = 'paid', paid_at = now(), updated_at = now() where id = a.signup_id;
        update dodo_checkout_attempts set status = 'paid', provider_subscription_id = p_subscription, payment_id = p_payment,
          checked_at = p_checked where id = a.id;
      else
        select * into strict s from business_subscriptions where id = a.business_subscription_id for update;
        if not s.payment_required or s.status in ('active','authenticated','cancel_at_period_end')
           or (s.dodo_subscription_id is not null and s.status not in ('cancelled','completed')) then
          raise exception 'Business already has a subscription';
        end if;
        update business_subscriptions set dodo_mode = p_mode, dodo_subscription_id = p_subscription,
          dodo_customer_id = p_customer, dodo_checked_at = null where id = s.id;
        update dodo_checkout_attempts set status = 'consumed', provider_subscription_id = p_subscription, payment_id = p_payment,
          checked_at = p_checked where id = a.id;
      end if;
    elsif a.provider_subscription_id is distinct from p_subscription then
      raise exception 'Subscription does not match checkout';
    end if;
  end if;
  select * into s from business_subscriptions where dodo_mode = p_mode and dodo_subscription_id = p_subscription for update;
  if found and (s.dodo_checked_at is null or s.dodo_checked_at < p_checked) then
    select sp.* into strict p from subscription_tier_prices sp join dodo_subscription_products m on m.tier_price_id = sp.id
      where m.mode = p_mode and m.product_id = p_product;
    update business_subscriptions set
      status = p_status, tier_id = p.tier_id, tier_price_id = p.id, interval = p.interval,
      current_period_start = case when p_status in ('active','cancel_at_period_end') then p_start else current_period_start end,
      current_period_end = case when p_status in ('active','cancel_at_period_end') then p_end else current_period_end end,
      grace_ends_at = case when p_status in ('past_due','halted') then coalesce(p_grace, grace_ends_at) else null end,
      cancel_at_period_end = p_cancel,
      pending_tier_price_id = case when pending_tier_price_id = p.id or p_cancel then null else pending_tier_price_id end,
      change_scheduled_at = case when pending_tier_price_id = p.id or p_cancel then null else change_scheduled_at end,
      cancelled_at = case when p_status = 'cancelled' then coalesce(cancelled_at, now()) else null end,
      dodo_checked_at = p_checked, updated_at = now() where id = s.id;
  end if;
  if p_event is not null then
    update dodo_webhook_inbox set status = 'processed', processed_at = now() where mode = p_mode and event_id = p_event;
  end if;
end $$;

create function public.perklyn_dodo_signup_identity(p_signup uuid)
returns uuid language sql security definer set search_path = public, pg_temp as $$
  select id from auth.users where raw_app_meta_data->>'perklyn_dodo_signup' = p_signup::text limit 1
$$;

create function public.perklyn_complete_dodo_signup(
  p_signup uuid, p_user uuid, p_device_key text, p_customer text,
  p_start timestamptz, p_end timestamptz
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare s pending_business_signups; a dodo_checkout_attempts; p subscription_tier_prices;
  profile jsonb; phone_key text; device_accounts jsonb; now_at timestamptz := now();
begin
  select * into strict a from dodo_checkout_attempts where signup_id = p_signup for update;
  select * into strict s from pending_business_signups where id = p_signup for update;
  if s.consumed_user_id is not null then
    if s.consumed_user_id <> p_user then raise exception 'Signup already completed'; end if;
    return (select value from kv_store_3a123995 where key = 'profile:' || p_user::text);
  end if;
  if a.status <> 'paid' or p_user is distinct from perklyn_dodo_signup_identity(p_signup)
    or p_end is null or p_end <= now_at then raise exception 'A verified active payment is required'; end if;
  phone_key := 'login:business:' || s.phone;
  perform pg_advisory_xact_lock(hashtextextended(p_device_key, 0));
  if exists(select 1 from kv_store_3a123995 where key = phone_key) then raise exception 'Business phone is already registered'; end if;
  select coalesce(value->'accountIds', '[]'::jsonb) into device_accounts from kv_store_3a123995 where key = p_device_key;
  device_accounts := coalesce(device_accounts, '[]'::jsonb);
  if jsonb_array_length(device_accounts) >= 5 then raise exception 'Device account limit reached'; end if;
  device_accounts := device_accounts || to_jsonb(p_user);
  profile := jsonb_build_object('id', p_user, 'role', 'business', 'name', s.owner_name, 'phone', s.phone,
    'email', s.email, 'businessName', s.business_name, 'signupMethod', 'dodo', 'createdAt', now_at);
  select * into strict p from subscription_tier_prices where id = a.tier_price_id;
  insert into business_subscriptions(owner_user_id, signup_method, payment_required, tier_id, tier_price_id, interval,
    dodo_subscription_id, dodo_customer_id, dodo_mode, status, current_period_start, current_period_end)
    values(p_user,'dodo',true,p.tier_id,p.id,p.interval,a.provider_subscription_id,p_customer,a.mode,'active',p_start,p_end);
  insert into kv_store_3a123995(key,value) values
    ('profile:' || p_user::text, profile), (phone_key, jsonb_build_object('email',s.email,'userId',p_user));
  insert into kv_store_3a123995(key,value) values
    (p_device_key,jsonb_build_object('accountIds',device_accounts,'count',jsonb_array_length(device_accounts),'updatedAt',now_at))
    on conflict (key) do update set value = excluded.value;
  update pending_business_signups set consumed_user_id = p_user, consumed_at = now_at, updated_at = now_at where id = p_signup;
  update dodo_checkout_attempts set status = 'consumed' where id = a.id;
  return profile;
end $$;

revoke all on function public.perklyn_publish_dodo_tier(uuid,text,jsonb),
  public.perklyn_apply_dodo_snapshot(text,text,uuid,text,text,text,text,text,timestamptz,timestamptz,timestamptz,boolean,timestamptz),
  public.perklyn_dodo_signup_identity(uuid), public.perklyn_complete_dodo_signup(uuid,uuid,text,text,timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.perklyn_publish_dodo_tier(uuid,text,jsonb),
  public.perklyn_apply_dodo_snapshot(text,text,uuid,text,text,text,text,text,timestamptz,timestamptz,timestamptz,boolean,timestamptz),
  public.perklyn_dodo_signup_identity(uuid), public.perklyn_complete_dodo_signup(uuid,uuid,text,text,timestamptz,timestamptz)
  to service_role;
