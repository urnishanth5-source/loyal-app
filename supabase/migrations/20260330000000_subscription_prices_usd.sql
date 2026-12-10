alter table public.subscription_tier_prices
  drop constraint if exists subscription_tier_prices_currency_check;

alter table public.subscription_tier_prices
  alter column currency set default 'USD';

alter table public.subscription_tier_prices
  add constraint subscription_tier_prices_currency_check
  check (currency in ('USD', 'INR'));

comment on column public.subscription_tier_prices.currency is
  'USD for current Perklyn plans; INR remains allowed for immutable historical plan records.';
