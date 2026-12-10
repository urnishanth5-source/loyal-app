create table if not exists public.subscription_tiers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  description text not null default '',
  entitlements jsonb not null default '[]'::jsonb,
  draft_monthly_paise bigint check (
    draft_monthly_paise is null or draft_monthly_paise > 0
  ),
  draft_annual_paise bigint check (
    draft_annual_paise is null or draft_annual_paise > 0
  ),
  published boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.subscription_tier_prices (
  id uuid primary key default gen_random_uuid(),
  tier_id uuid not null references public.subscription_tiers(id),
  interval text not null check (interval in ('monthly', 'annual')),
  amount_paise bigint not null check (amount_paise > 0),
  currency text not null default 'INR' check (currency = 'INR'),
  tax_inclusive boolean not null default true,
  razorpay_plan_id text not null unique,
  published_at timestamptz not null default now(),
  retired_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists subscription_tier_active_interval
  on public.subscription_tier_prices(tier_id, interval)
  where retired_at is null;

create table if not exists public.business_subscriptions (
  id uuid primary key default gen_random_uuid(),
  business_id bigint unique,
  owner_user_id uuid not null,
  signup_method text not null check (
    signup_method in ('razorpay', 'code', 'grandfathered', 'admin_converted')
  ),
  payment_required boolean not null default false,
  tier_id uuid references public.subscription_tiers(id),
  tier_price_id uuid references public.subscription_tier_prices(id),
  interval text check (interval is null or interval in ('monthly', 'annual')),
  razorpay_subscription_id text unique,
  status text not null default 'pending' check (
    status in (
      'exempt', 'pending', 'authenticated', 'active', 'past_due',
      'cancel_at_period_end', 'cancelled', 'halted', 'completed'
    )
  ),
  current_period_start timestamptz,
  current_period_end timestamptz,
  grace_ends_at timestamptz,
  access_override text not null default 'none' check (
    access_override in ('none', 'force_active', 'force_restricted')
  ),
  pending_tier_price_id uuid references public.subscription_tier_prices(id),
  change_scheduled_at timestamptz,
  cancel_at_period_end boolean not null default false,
  cancelled_at timestamptz,
  cancellation_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists business_subscriptions_owner
  on public.business_subscriptions(owner_user_id);
create index if not exists business_subscriptions_razorpay
  on public.business_subscriptions(razorpay_subscription_id);

create table if not exists public.pending_business_signups (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  owner_name text not null,
  business_name text not null,
  phone text not null,
  email text not null,
  tier_price_id uuid not null references public.subscription_tier_prices(id),
  razorpay_subscription_id text not null unique,
  payment_status text not null default 'created',
  expires_at timestamptz not null,
  paid_at timestamptz,
  consumed_user_id uuid,
  consumed_at timestamptz,
  support_review_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists pending_business_signups_phone
  on public.pending_business_signups(phone);
create index if not exists pending_business_signups_email
  on public.pending_business_signups(email);

create table if not exists public.razorpay_webhook_events (
  event_id text primary key,
  event_type text not null,
  razorpay_subscription_id text,
  razorpay_payment_id text,
  payload jsonb not null,
  processing_status text not null default 'received' check (
    processing_status in ('received', 'processed', 'failed')
  ),
  processing_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

alter table public.subscription_tiers enable row level security;
alter table public.subscription_tier_prices enable row level security;
alter table public.business_subscriptions enable row level security;
alter table public.pending_business_signups enable row level security;
alter table public.razorpay_webhook_events enable row level security;
alter table public.subscription_tiers force row level security;
alter table public.subscription_tier_prices force row level security;
alter table public.business_subscriptions force row level security;
alter table public.pending_business_signups force row level security;
alter table public.razorpay_webhook_events force row level security;

revoke all on public.subscription_tiers from public, anon, authenticated;
revoke all on public.subscription_tier_prices from public, anon, authenticated;
revoke all on public.business_subscriptions from public, anon, authenticated;
revoke all on public.pending_business_signups from public, anon, authenticated;
revoke all on public.razorpay_webhook_events from public, anon, authenticated;

create or replace function public.perklyn_publish_subscription_price(
  p_tier_id uuid,
  p_interval text,
  p_amount_paise bigint,
  p_razorpay_plan_id text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_price public.subscription_tier_prices%rowtype;
begin
  if p_interval not in ('monthly', 'annual') or p_amount_paise <= 0 then
    raise exception 'Invalid subscription price';
  end if;
  update public.subscription_tier_prices
  set retired_at = clock_timestamp()
  where tier_id = p_tier_id
    and interval = p_interval
    and retired_at is null;
  insert into public.subscription_tier_prices(
    tier_id, interval, amount_paise, razorpay_plan_id
  ) values (
    p_tier_id, p_interval, p_amount_paise, p_razorpay_plan_id
  )
  returning * into v_price;
  return to_jsonb(v_price);
end;
$$;

revoke all on function public.perklyn_publish_subscription_price(
  uuid, text, bigint, text
) from public, anon, authenticated;
grant execute on function public.perklyn_publish_subscription_price(
  uuid, text, bigint, text
) to service_role;
