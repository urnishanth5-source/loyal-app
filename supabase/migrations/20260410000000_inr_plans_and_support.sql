alter table public.subscription_tiers
  add column monthly_support_limit smallint not null default 0
    check (monthly_support_limit between 0 and 100);

update public.subscription_tiers t
set name = v.name, description = v.description, entitlements = v.entitlements::jsonb,
    draft_monthly_paise = v.monthly, draft_annual_paise = v.annual,
    monthly_support_limit = v.support, annual_billing_months = 12,
    list_monthly_paise = null, discount_percent = 0, updated_at = now()
from (values
  ('starter', 'Base', 'Start a loyalty program and make every visit count.',
    '["loyalty","points","rfid","nfc","rewards","card","connect"]', 29900, 269900, 2),
  ('pro', 'Pro', 'Run checkout and loyalty together from one place.',
    '["loyalty","points","rfid","nfc","rewards","card","connect","broadcast","billing","website","accounts"]', 60000, 549900, 5),
  ('max', 'Max', 'Manage more of your business and stay connected to customers.',
    '["loyalty","points","rfid","nfc","rewards","card","connect","broadcast","billing","website","accounts","beacon","custom"]', 89900, 849900, 7)
) v(slug, name, description, entitlements, monthly, annual, support)
where t.slug = v.slug;

-- Retain immutable prices and provider mappings for renewals and in-flight checkout.
update public.subscription_tier_prices p set retired_at = now()
from public.subscription_tiers t
where t.id = p.tier_id and t.slug in ('starter', 'pro', 'max') and p.currency <> 'INR' and p.retired_at is null;

alter table public.subscription_tier_prices alter column currency set default 'INR';
comment on column public.subscription_tier_prices.currency is 'INR for new offers; historical payments keep their original currency.';

create or replace function public.perklyn_publish_dodo_tier(p_tier uuid, p_mode text, p_products jsonb)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare t subscription_tiers; v record; price uuid; amount bigint;
begin
  select * into strict t from subscription_tiers where id = p_tier for update;
  for v in select * from jsonb_to_recordset(p_products) as x(interval text, cents bigint, product text, tax_inclusive boolean) loop
    amount := case v.interval when 'monthly' then t.draft_monthly_paise when 'annual' then t.draft_annual_paise end;
    if amount is null or amount <> v.cents then raise exception 'Tier changed; review prices and publish again'; end if;
    select id into price from subscription_tier_prices where tier_id = p_tier and interval = v.interval
      and retired_at is null and currency = 'INR' and amount_paise = amount and tax_inclusive = v.tax_inclusive
      and not exists (select 1 from dodo_subscription_products m where m.tier_price_id = subscription_tier_prices.id
        and m.mode = p_mode and m.product_id <> v.product);
    if price is null then
      update subscription_tier_prices set retired_at = now()
      where tier_id = p_tier and interval = v.interval and retired_at is null;
      insert into subscription_tier_prices(tier_id, interval, amount_paise, currency, tax_inclusive)
        values(p_tier, v.interval, amount, 'INR', v.tax_inclusive) returning id into price;
    end if;
    insert into dodo_subscription_products values(price, p_mode, v.product)
      on conflict (tier_price_id, mode) do nothing;
  end loop;
  update subscription_tiers set published = true, archived_at = null, updated_at = now() where id = p_tier;
end $$;

create function public.perklyn_publish_inr_catalog(p_mode text, p_tiers jsonb)
returns void language plpgsql security invoker set search_path = public, pg_temp as $$
declare tier record;
begin
  for tier in select * from jsonb_to_recordset(p_tiers) as x(id uuid, products jsonb) order by id loop
    perform public.perklyn_publish_dodo_tier(tier.id, p_mode, tier.products);
  end loop;
end $$;
revoke all on function public.perklyn_publish_inr_catalog(text, jsonb) from public, anon, authenticated;
grant execute on function public.perklyn_publish_inr_catalog(text, jsonb) to service_role;

create table public.business_support_requests (
  id uuid primary key default gen_random_uuid(),
  business_id bigint not null,
  owner_user_id uuid not null,
  kind text not null check (kind in ('support', 'custom')),
  subject text not null check (char_length(subject) between 1 and 120),
  message text not null check (char_length(message) between 1 and 3000),
  reply text not null default '' check (char_length(reply) <= 3000),
  status text not null default 'open' check (status in ('open', 'resolved')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index business_support_requests_inbox on public.business_support_requests (business_id, owner_user_id, created_at desc);
alter table public.business_support_requests enable row level security;
revoke all on public.business_support_requests from public, anon, authenticated;
grant select, insert, update on public.business_support_requests to service_role;

create function public.perklyn_open_support_counts()
returns table (business_id bigint, open_count bigint) language sql stable security invoker
set search_path = public, pg_temp as $$
  select business_id, count(*) from business_support_requests where status = 'open' group by business_id;
$$;
revoke all on function public.perklyn_open_support_counts() from public, anon, authenticated;
grant execute on function public.perklyn_open_support_counts() to service_role;

create function public.perklyn_submit_business_support(
  p_business bigint, p_owner uuid, p_kind text, p_subject text, p_message text, p_limit integer
) returns boolean language plpgsql security invoker set search_path = public, pg_temp as $$
declare month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
begin
  perform pg_advisory_xact_lock(p_business);
  if p_kind = 'support' and (select count(*) from business_support_requests
    where business_id = p_business and owner_user_id = p_owner and kind = 'support' and created_at >= month_start) >= p_limit
  then return false; end if;
  insert into business_support_requests (business_id, owner_user_id, kind, subject, message)
    values (p_business, p_owner, p_kind, p_subject, p_message);
  return true;
end $$;
revoke all on function public.perklyn_submit_business_support(bigint, uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.perklyn_submit_business_support(bigint, uuid, text, text, text, integer) to service_role;
