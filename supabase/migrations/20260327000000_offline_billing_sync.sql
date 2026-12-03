alter table public.billing_invoices
  add column if not exists occurred_at timestamptz;

update public.billing_invoices
set occurred_at = created_at
where occurred_at is null;

alter table public.billing_invoices
  alter column occurred_at set default now(),
  alter column occurred_at set not null;

create index if not exists billing_invoices_business_occurred
  on public.billing_invoices(business_id, occurred_at desc);
