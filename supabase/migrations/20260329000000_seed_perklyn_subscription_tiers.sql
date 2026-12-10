alter table public.subscription_tiers
  add column if not exists list_monthly_paise bigint check (
    list_monthly_paise is null or list_monthly_paise > 0
  ),
  add column if not exists discount_percent smallint not null default 0 check (
    discount_percent between 0 and 100
  ),
  add column if not exists annual_billing_months smallint not null default 12 check (
    annual_billing_months between 1 and 12
  ),
  add column if not exists sort_order smallint not null default 100;

insert into public.subscription_tiers (
  name,
  slug,
  description,
  entitlements,
  draft_monthly_paise,
  draft_annual_paise,
  list_monthly_paise,
  discount_percent,
  annual_billing_months,
  sort_order
) values
  (
    'Starter',
    'starter',
    'Loyalty points for essential customer rewards.',
    '["loyalty"]'::jsonb,
    1000,
    10000,
    2000,
    50,
    10,
    10
  ),
  (
    'Pro',
    'pro',
    'Loyalty plus Billing / POS for growing businesses.',
    '["loyalty", "billing"]'::jsonb,
    2500,
    25000,
    5000,
    50,
    10,
    20
  ),
  (
    'Max',
    'max',
    'Complete Perklyn access, including accounting and connected experiences.',
    '["loyalty", "billing", "accounts", "nfc", "rfid", "broadcast"]'::jsonb,
    3500,
    35000,
    7000,
    50,
    10,
    30
  )
on conflict (slug) do update set
  name = excluded.name,
  description = excluded.description,
  entitlements = excluded.entitlements,
  draft_monthly_paise = excluded.draft_monthly_paise,
  draft_annual_paise = excluded.draft_annual_paise,
  list_monthly_paise = excluded.list_monthly_paise,
  discount_percent = excluded.discount_percent,
  annual_billing_months = excluded.annual_billing_months,
  sort_order = excluded.sort_order,
  archived_at = null,
  updated_at = now();
