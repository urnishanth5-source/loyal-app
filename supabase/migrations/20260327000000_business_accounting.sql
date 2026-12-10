alter table public.billing_catalog_items
  add column if not exists cost_price_paise bigint
  check (cost_price_paise is null or cost_price_paise >= 0);

create table if not exists public.accounting_profiles (
  business_id bigint primary key,
  owner_user_id uuid not null,
  started_at date not null,
  opening_stock_paise bigint not null default 0 check (opening_stock_paise >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.accounting_journal_entries (
  id uuid primary key,
  business_id bigint not null,
  owner_user_id uuid not null,
  entry_date date not null,
  entry_type text not null check (
    entry_type in (
      'opening', 'expense', 'purchase', 'capital', 'withdrawal',
      'other_income', 'transfer', 'adjustment'
    )
  ),
  description text not null,
  reference text,
  source_type text not null default 'manual',
  source_id text,
  replaces_entry_id uuid references public.accounting_journal_entries(id),
  voided_at timestamptz,
  void_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists accounting_journal_source
  on public.accounting_journal_entries(business_id, source_type, source_id)
  where source_id is not null;
create index if not exists accounting_journal_business_date
  on public.accounting_journal_entries(business_id, entry_date desc, created_at desc);

create table if not exists public.accounting_journal_lines (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.accounting_journal_entries(id) on delete cascade,
  account_code text not null,
  debit_paise bigint not null default 0 check (debit_paise >= 0),
  credit_paise bigint not null default 0 check (credit_paise >= 0),
  check (
    (debit_paise > 0 and credit_paise = 0)
    or (credit_paise > 0 and debit_paise = 0)
  )
);

alter table public.accounting_profiles enable row level security;
alter table public.accounting_journal_entries enable row level security;
alter table public.accounting_journal_lines enable row level security;
alter table public.accounting_profiles force row level security;
alter table public.accounting_journal_entries force row level security;
alter table public.accounting_journal_lines force row level security;

revoke all on public.accounting_profiles from public, anon, authenticated;
revoke all on public.accounting_journal_entries from public, anon, authenticated;
revoke all on public.accounting_journal_lines from public, anon, authenticated;

create or replace function public.perklyn_post_accounting_entry(
  p_entry jsonb,
  p_lines jsonb,
  p_replace_entry_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_entry_id uuid := (p_entry->>'id')::uuid;
  v_business_id bigint := (p_entry->>'business_id')::bigint;
  v_debits bigint;
  v_credits bigint;
begin
  select
    coalesce(sum((line->>'debit_paise')::bigint), 0),
    coalesce(sum((line->>'credit_paise')::bigint), 0)
  into v_debits, v_credits
  from jsonb_array_elements(p_lines) line;

  if jsonb_array_length(p_lines) < 2 or v_debits <= 0 or v_debits <> v_credits then
    raise exception 'Accounting entry is not balanced';
  end if;

  if p_replace_entry_id is not null then
    update public.accounting_journal_entries
    set voided_at = clock_timestamp(),
        void_reason = 'Replaced by corrected entry',
        updated_at = clock_timestamp()
    where id = p_replace_entry_id
      and business_id = v_business_id
      and source_type = 'manual'
      and voided_at is null;
    if not found then raise exception 'Original accounting entry was not found'; end if;
  end if;

  insert into public.accounting_journal_entries(
    id, business_id, owner_user_id, entry_date, entry_type, description,
    reference, source_type, source_id, replaces_entry_id
  ) values (
    v_entry_id, v_business_id, (p_entry->>'owner_user_id')::uuid,
    (p_entry->>'entry_date')::date, p_entry->>'entry_type',
    p_entry->>'description', nullif(p_entry->>'reference', ''),
    coalesce(nullif(p_entry->>'source_type', ''), 'manual'),
    nullif(p_entry->>'source_id', ''), p_replace_entry_id
  );

  insert into public.accounting_journal_lines(
    entry_id, account_code, debit_paise, credit_paise
  )
  select
    v_entry_id, line->>'account_code',
    coalesce((line->>'debit_paise')::bigint, 0),
    coalesce((line->>'credit_paise')::bigint, 0)
  from jsonb_array_elements(p_lines) line;

  return jsonb_build_object('id', v_entry_id);
end;
$$;

revoke all on function public.perklyn_post_accounting_entry(jsonb, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.perklyn_post_accounting_entry(jsonb, jsonb, uuid)
  to service_role;
