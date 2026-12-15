alter table public.billing_invoices
  drop constraint if exists billing_invoices_total_paise_check;

alter table public.billing_invoices
  add column if not exists transaction_type text not null default 'sale',
  add column if not exists purchase_subtotal_paise bigint not null default 0,
  add column if not exists return_subtotal_paise bigint not null default 0;

alter table public.billing_invoices
  drop constraint if exists billing_invoices_transaction_type_check;

alter table public.billing_invoices
  add constraint billing_invoices_transaction_type_check
  check (transaction_type in ('sale', 'return'));

update public.billing_invoices
set purchase_subtotal_paise = subtotal_paise
where purchase_subtotal_paise = 0
  and return_subtotal_paise = 0;

alter table public.billing_invoice_items
  add column if not exists line_type text not null default 'purchase';

alter table public.billing_invoice_items
  drop constraint if exists billing_invoice_items_line_type_check;

alter table public.billing_invoice_items
  add constraint billing_invoice_items_line_type_check
  check (line_type in ('purchase', 'return'));

create or replace function public.perklyn_decrement_billing_stock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item_type text;
  v_stock numeric(14,3);
begin
  if new.catalog_item_id is null then
    return new;
  end if;

  select catalog.item_type, catalog.stock_quantity
  into v_item_type, v_stock
  from public.billing_catalog_items catalog
  join public.billing_invoices invoice
    on invoice.id = new.invoice_id
    and invoice.business_id = catalog.business_id
  where catalog.id = new.catalog_item_id
  for update;

  if not found then
    raise exception 'Catalog item no longer exists';
  end if;

  if v_item_type = 'product' and v_stock is not null then
    update public.billing_catalog_items
    set stock_quantity = stock_quantity +
        case when new.line_type = 'return' then new.quantity else -new.quantity end,
        updated_at = clock_timestamp()
    where id = new.catalog_item_id;
  end if;
  return new;
end;
$$;

create or replace function public.perklyn_sync_billing_purchase_subtotal()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.transaction_type = 'sale' and new.return_subtotal_paise = 0 then
    new.purchase_subtotal_paise := new.subtotal_paise;
  end if;
  return new;
end;
$$;

drop trigger if exists billing_invoice_sync_purchase_subtotal
  on public.billing_invoices;

create trigger billing_invoice_sync_purchase_subtotal
before insert or update of subtotal_paise, return_subtotal_paise
on public.billing_invoices
for each row execute function public.perklyn_sync_billing_purchase_subtotal();

create or replace function public.perklyn_finalize_billing_invoice(
  p_business_id bigint,
  p_owner_user_id uuid,
  p_invoice jsonb,
  p_items jsonb,
  p_payments jsonb,
  p_membership_key text default null,
  p_activity jsonb default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.billing_invoices%rowtype;
  v_sequence bigint;
  v_invoice_number text;
  v_invoice_id uuid := (p_invoice->>'id')::uuid;
  v_membership jsonb;
  v_state jsonb;
  v_balance bigint;
  v_customers jsonb;
begin
  select * into v_existing
  from public.billing_invoices
  where business_id = p_business_id
    and idempotency_key = (p_invoice->>'idempotency_key')::uuid;
  if found then
    return jsonb_build_object('invoice', to_jsonb(v_existing), 'duplicate', true);
  end if;

  insert into public.billing_document_counters(
    business_id, fiscal_year, document_type, next_number
  )
  values (p_business_id, p_invoice->>'fiscal_year', 'invoice', 1)
  on conflict do nothing;

  select next_number into v_sequence
  from public.billing_document_counters
  where business_id = p_business_id
    and fiscal_year = p_invoice->>'fiscal_year'
    and document_type = 'invoice'
  for update;

  update public.billing_document_counters
  set next_number = next_number + 1
  where business_id = p_business_id
    and fiscal_year = p_invoice->>'fiscal_year'
    and document_type = 'invoice';

  v_invoice_number :=
    (p_invoice->>'invoice_prefix') || '/' ||
    (p_invoice->>'fiscal_year') || '/' ||
    lpad(v_sequence::text, 6, '0');

  insert into public.billing_invoices(
    id, business_id, owner_user_id, invoice_number, fiscal_year, customer_id,
    customer_name, customer_phone, place_of_supply_code, subtotal_paise,
    purchase_subtotal_paise, return_subtotal_paise, line_discount_paise,
    cart_discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise,
    total_paise, transaction_type, points_per_rupee_snapshot, points_awarded,
    seller_snapshot, idempotency_key
  ) values (
    v_invoice_id, p_business_id, p_owner_user_id, v_invoice_number,
    p_invoice->>'fiscal_year', nullif(p_invoice->>'customer_id', ''),
    nullif(p_invoice->>'customer_name', ''),
    nullif(p_invoice->>'customer_phone', ''),
    p_invoice->>'place_of_supply_code',
    (p_invoice->>'subtotal_paise')::bigint,
    (p_invoice->>'purchase_subtotal_paise')::bigint,
    (p_invoice->>'return_subtotal_paise')::bigint,
    (p_invoice->>'line_discount_paise')::bigint,
    (p_invoice->>'cart_discount_paise')::bigint,
    (p_invoice->>'taxable_paise')::bigint,
    (p_invoice->>'cgst_paise')::bigint,
    (p_invoice->>'sgst_paise')::bigint,
    (p_invoice->>'igst_paise')::bigint,
    (p_invoice->>'total_paise')::bigint,
    p_invoice->>'transaction_type',
    (p_invoice->>'points_per_rupee_snapshot')::numeric,
    (p_invoice->>'points_awarded')::integer,
    p_invoice->'seller_snapshot',
    (p_invoice->>'idempotency_key')::uuid
  );

  insert into public.billing_invoice_items(
    id, invoice_id, catalog_item_id, line_number, line_type, item_type, name,
    hsn_sac, unit, quantity, unit_price_paise, price_includes_tax, gst_rate_bps,
    gross_before_discount_paise, line_discount_paise,
    allocated_cart_discount_paise, taxable_paise, cgst_paise, sgst_paise,
    igst_paise, total_paise
  )
  select
    (item->>'id')::uuid,
    v_invoice_id,
    nullif(item->>'catalog_item_id', '')::uuid,
    (item->>'line_number')::integer,
    coalesce(nullif(item->>'line_type', ''), 'purchase'),
    item->>'item_type',
    item->>'name',
    item->>'hsn_sac',
    item->>'unit',
    (item->>'quantity')::numeric,
    (item->>'unit_price_paise')::bigint,
    (item->>'price_includes_tax')::boolean,
    (item->>'gst_rate_bps')::integer,
    (item->>'gross_before_discount_paise')::bigint,
    (item->>'line_discount_paise')::bigint,
    (item->>'allocated_cart_discount_paise')::bigint,
    (item->>'taxable_paise')::bigint,
    (item->>'cgst_paise')::bigint,
    (item->>'sgst_paise')::bigint,
    (item->>'igst_paise')::bigint,
    (item->>'total_paise')::bigint
  from jsonb_array_elements(p_items) as item;

  insert into public.billing_payments(
    id, invoice_id, payment_mode, amount_paise, reference
  )
  select
    (payment->>'id')::uuid,
    v_invoice_id,
    payment->>'payment_mode',
    (payment->>'amount_paise')::bigint,
    nullif(payment->>'reference', '')
  from jsonb_array_elements(p_payments) as payment;

  if p_membership_key is not null
    and (p_invoice->>'points_awarded')::integer > 0 then
    select value into v_membership
    from public.kv_store_3a123995
    where key = p_membership_key
    for update;

    if v_membership is not null then
      v_balance :=
        coalesce((v_membership->>'points')::bigint, 0) +
        (p_invoice->>'points_awarded')::integer;
      v_membership := v_membership || jsonb_build_object(
        'points', v_balance,
        'updatedAt', clock_timestamp(),
        'transactions',
        jsonb_build_array(p_activity) ||
          coalesce(v_membership->'transactions', '[]'::jsonb)
      );
      update public.kv_store_3a123995
      set value = v_membership
      where key = p_membership_key;

      select value into v_state
      from public.kv_store_3a123995
      where key = 'state:' || p_owner_user_id::text
      for update;

      if v_state is not null then
        select coalesce(jsonb_agg(
          case
            when regexp_replace(customer->>'phone', '\D', '', 'g') =
              regexp_replace(p_invoice->>'customer_phone', '\D', '', 'g')
            then customer || jsonb_build_object('points', v_balance)
            else customer
          end
        ), '[]'::jsonb)
        into v_customers
        from jsonb_array_elements(
          coalesce(v_state->'customers', '[]'::jsonb)
        ) customer;

        v_state := v_state || jsonb_build_object(
          'customers', v_customers,
          'activities',
          jsonb_build_array(p_activity) ||
            coalesce(v_state->'activities', '[]'::jsonb)
        );
        update public.kv_store_3a123995
        set value = v_state
        where key = 'state:' || p_owner_user_id::text;
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'invoice', (
      select to_jsonb(invoice)
      from public.billing_invoices invoice
      where id = v_invoice_id
    ),
    'balance', v_balance,
    'duplicate', false
  );
end;
$$;

create or replace function public.perklyn_delete_billing_invoice(
  p_business_id bigint,
  p_owner_user_id uuid,
  p_invoice_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_invoice public.billing_invoices%rowtype;
  v_item public.billing_invoice_items%rowtype;
  v_membership_key text;
  v_membership jsonb;
  v_balance bigint;
  v_state jsonb;
  v_customers jsonb;
  v_transactions jsonb;
  v_activities jsonb;
begin
  select * into v_invoice
  from public.billing_invoices
  where id = p_invoice_id
    and business_id = p_business_id
    and owner_user_id = p_owner_user_id
  for update;
  if not found then raise exception 'Invoice not found'; end if;
  if exists (
    select 1 from public.billing_credit_notes where invoice_id = p_invoice_id
  ) then
    raise exception 'Invoices with credit notes cannot be deleted';
  end if;

  for v_item in
    select * from public.billing_invoice_items
    where invoice_id = p_invoice_id
    for update
  loop
    if v_item.catalog_item_id is not null
      and v_item.item_type = 'product' then
      update public.billing_catalog_items
      set stock_quantity = stock_quantity +
          case
            when v_item.line_type = 'return'
            then -v_item.quantity
            else v_item.quantity
          end,
          updated_at = clock_timestamp()
      where id = v_item.catalog_item_id
        and stock_quantity is not null;
    end if;
  end loop;

  if v_invoice.customer_phone is not null
    and v_invoice.points_awarded > 0 then
    v_membership_key :=
      'pending:' ||
      regexp_replace(v_invoice.customer_phone, '\D', '', 'g') ||
      ':' || p_business_id;
    select value into v_membership
    from public.kv_store_3a123995
    where key = v_membership_key
    for update;

    if v_membership is not null then
      v_balance := greatest(
        0,
        coalesce((v_membership->>'points')::bigint, 0) -
          v_invoice.points_awarded
      );
      select coalesce(jsonb_agg(transaction), '[]'::jsonb)
      into v_transactions
      from jsonb_array_elements(
        coalesce(v_membership->'transactions', '[]'::jsonb)
      ) transaction
      where transaction->>'id' <> 'billing:' || p_invoice_id::text;

      v_membership := v_membership || jsonb_build_object(
        'points', v_balance,
        'updatedAt', clock_timestamp(),
        'transactions', v_transactions
      );
      update public.kv_store_3a123995
      set value = v_membership
      where key = v_membership_key;

      select value into v_state
      from public.kv_store_3a123995
      where key = 'state:' || p_owner_user_id::text
      for update;

      if v_state is not null then
        select coalesce(jsonb_agg(
          case
            when regexp_replace(customer->>'phone', '\D', '', 'g') =
              regexp_replace(v_invoice.customer_phone, '\D', '', 'g')
            then customer || jsonb_build_object('points', v_balance)
            else customer
          end
        ), '[]'::jsonb)
        into v_customers
        from jsonb_array_elements(
          coalesce(v_state->'customers', '[]'::jsonb)
        ) customer;

        select coalesce(jsonb_agg(activity), '[]'::jsonb)
        into v_activities
        from jsonb_array_elements(
          coalesce(v_state->'activities', '[]'::jsonb)
        ) activity
        where activity->>'id' <> 'billing:' || p_invoice_id::text;

        update public.kv_store_3a123995
        set value = v_state || jsonb_build_object(
          'customers', v_customers,
          'activities', v_activities
        )
        where key = 'state:' || p_owner_user_id::text;
      end if;
    end if;
  end if;

  delete from public.billing_payments where invoice_id = p_invoice_id;
  delete from public.billing_invoice_items where invoice_id = p_invoice_id;
  delete from public.billing_invoices where id = p_invoice_id;

  return jsonb_build_object(
    'deleted', true,
    'invoiceId', p_invoice_id,
    'totalPaise', v_invoice.total_paise
  );
end;
$$;

revoke all on function public.perklyn_decrement_billing_stock()
  from public, anon, authenticated;
revoke all on function public.perklyn_sync_billing_purchase_subtotal()
  from public, anon, authenticated;
revoke all on function public.perklyn_finalize_billing_invoice(
  bigint, uuid, jsonb, jsonb, jsonb, text, jsonb
) from public, anon, authenticated;
revoke all on function public.perklyn_delete_billing_invoice(
  bigint, uuid, uuid
) from public, anon, authenticated;
