begin;

alter table public.billing_settings
  add column if not exists stock_movement_rules jsonb not null
    default '{"fastDays":7,"fastMinimum":5,"slowDays":30,"deadDays":60}'::jsonb;

create table public.billing_stock_movement_events (
  id bigint generated always as identity primary key,
  business_id bigint not null,
  catalog_item_id uuid not null references public.billing_catalog_items(id) on delete cascade,
  transaction_id text not null default pg_current_xact_id()::text,
  occurred_at timestamptz not null default clock_timestamp(),
  kind text not null check (kind in ('balance', 'close', 'purchase', 'return', 'credit')),
  quantity numeric(15,3) not null,
  receipt_date date,
  source text check (source in ('manual', 'excel')),
  invoice_id uuid,
  line_id uuid
);

create index billing_stock_movement_item_order
  on public.billing_stock_movement_events (catalog_item_id, id);
create index billing_stock_movement_dated_items
  on public.billing_stock_movement_events (business_id, catalog_item_id)
  where receipt_date is not null;
alter table public.billing_stock_movement_events enable row level security;
revoke all on public.billing_stock_movement_events from public, anon, authenticated;

create function public.perklyn_journal_stock_balance()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  prior numeric;
  next_quantity numeric;
  delta numeric;
  receipt date;
  origin text;
begin
  if tg_op = 'UPDATE' and old.item_type = 'product' then prior := old.stock_quantity; end if;
  if new.item_type = 'product' then next_quantity := new.stock_quantity; end if;
  if prior is not distinct from next_quantity then return new; end if;
  delta := coalesce(next_quantity, 0) - coalesce(prior, 0);
  if delta > 0 and next_quantity is not null then
    origin := nullif(current_setting('perklyn.stock_receipt_source', true), '');
    if origin in ('manual', 'excel') then
      receipt := nullif(current_setting('perklyn.stock_receipt_date', true), '')::date;
    end if;
  end if;
  insert into public.billing_stock_movement_events
    (business_id, catalog_item_id, kind, quantity, receipt_date, source)
  values (new.business_id, new.id, case when next_quantity is null then 'close' else 'balance' end,
    delta, receipt, case when receipt is not null then origin end);
  return new;
end;
$$;

create function public.perklyn_journal_stock_line()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  line public.billing_invoice_items;
  catalog public.billing_catalog_items;
begin
  if tg_op = 'DELETE' then line := old; else line := new; end if;
  if line.catalog_item_id is not null and line.item_type = 'product' then
    select * into catalog from public.billing_catalog_items where id = line.catalog_item_id;
    if catalog.item_type = 'product' and catalog.stock_quantity is not null then
      insert into public.billing_stock_movement_events
        (business_id, catalog_item_id, kind, quantity, invoice_id, line_id)
      values (catalog.business_id, catalog.id, case when line.line_type = 'return' then 'return' else 'purchase' end,
        case when tg_op = 'DELETE' then -line.quantity else line.quantity end, line.invoice_id, line.id);
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create function public.perklyn_journal_stock_credit()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.billing_stock_movement_events
    (business_id, catalog_item_id, kind, quantity, invoice_id, line_id)
  select catalog.business_id, catalog.id, 'credit', new.quantity, line.invoice_id, line.id
  from public.billing_invoice_items line
  join public.billing_catalog_items catalog on catalog.id = line.catalog_item_id
  where line.id = new.invoice_item_id and line.item_type = 'product'
    and catalog.item_type = 'product' and catalog.stock_quantity is not null;
  return new;
end;
$$;

-- The baseline and trigger installation share the same catalog write lock. Invoice
-- transactions change catalog stock before their journal line commits.
lock table public.billing_invoice_items, public.billing_credit_note_items, public.billing_catalog_items
  in share row exclusive mode;

insert into public.billing_stock_movement_events (business_id, catalog_item_id, kind, quantity)
select business_id, id, 'balance', stock_quantity
from public.billing_catalog_items
where item_type = 'product' and stock_quantity is not null and stock_quantity <> 0;

create trigger billing_stock_journal_balance
after insert or update of stock_quantity, item_type on public.billing_catalog_items
for each row execute function public.perklyn_journal_stock_balance();
create trigger billing_stock_journal_line
after insert or delete on public.billing_invoice_items
for each row execute function public.perklyn_journal_stock_line();
create trigger billing_stock_journal_credit
after insert on public.billing_credit_note_items
for each row execute function public.perklyn_journal_stock_credit();

-- Called only after the Edge Function authorizes the business and validates catalog input.
create function public.perklyn_write_dated_catalog(
  p_rows jsonb, p_business_id bigint, p_owner_id uuid, p_source text, p_update boolean
) returns setof public.billing_catalog_items
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  entry jsonb;
  input public.billing_catalog_items;
  saved public.billing_catalog_items;
  receipt date;
  today date := (clock_timestamp() at time zone 'Asia/Kolkata')::date;
begin
  if p_source not in ('manual', 'excel') then raise exception 'Invalid stock source'; end if;
  for entry in select value from jsonb_array_elements(p_rows) order by value ->> 'id' loop
    input := jsonb_populate_record(null::public.billing_catalog_items, entry);
    if input.business_id is distinct from p_business_id or input.owner_user_id is distinct from p_owner_id then
      raise exception 'Invalid catalog business';
    end if;
    receipt := case when p_source = 'manual' then today else nullif(entry ->> 'stock_added_date', '')::date end;
    if receipt > today then raise exception 'Stock Added Date cannot be in the future.'; end if;
    perform set_config('perklyn.stock_receipt_source', p_source, true);
    perform set_config('perklyn.stock_receipt_date', coalesce(receipt::text, ''), true);
    if p_update then
      update public.billing_catalog_items item set
        (item_type, name, category, brand, design, size, sku, barcode, hsn_sac, unit, price_paise,
          cost_price_paise, gst_rate_bps, price_includes_tax, stock_quantity, custom_values,
          discount_type, discount_value, active, updated_at) =
        (input.item_type, input.name, input.category, input.brand, input.design, input.size, input.sku,
          input.barcode, input.hsn_sac, input.unit, input.price_paise, input.cost_price_paise,
          input.gst_rate_bps, input.price_includes_tax, input.stock_quantity, input.custom_values,
          input.discount_type, input.discount_value, input.active, input.updated_at)
      where item.id = input.id and item.business_id = p_business_id and item.owner_user_id = p_owner_id
      returning item.* into saved;
      if not found then raise exception 'Item ID was not found in this business.'; end if;
    else
      insert into public.billing_catalog_items (
        id, business_id, owner_user_id, item_type, name, category, brand, design, size, sku, barcode,
        hsn_sac, unit, price_paise, cost_price_paise, gst_rate_bps, price_includes_tax, stock_quantity,
        custom_values, discount_type, discount_value, active, updated_at
      ) values (
        input.id, p_business_id, p_owner_id, input.item_type, input.name, input.category, input.brand,
        input.design, input.size, input.sku, input.barcode, input.hsn_sac, input.unit, input.price_paise,
        input.cost_price_paise, input.gst_rate_bps, input.price_includes_tax, input.stock_quantity,
        input.custom_values, input.discount_type, input.discount_value, input.active, input.updated_at
      ) returning * into saved;
    end if;
    return next saved;
  end loop;
  perform set_config('perklyn.stock_receipt_source', '', true);
  perform set_config('perklyn.stock_receipt_date', '', true);
end;
$$;

-- One statement, so settings, catalog and events are all from the same snapshot.
create function public.perklyn_stock_movement_snapshot(
  p_business_id bigint, p_owner_id uuid, p_filters jsonb
) returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'today', (statement_timestamp() at time zone 'Asia/Kolkata')::date,
    'rules', (select stock_movement_rules from public.billing_settings
      where business_id = p_business_id and owner_user_id = p_owner_id),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object('item', to_jsonb(item), 'events', history.events))
      from public.billing_catalog_items item
      cross join lateral (
        select jsonb_agg(jsonb_build_object(
          'id', event.id::text, 'transaction_id', event.transaction_id, 'occurred_at', event.occurred_at,
          'kind', event.kind, 'quantity', event.quantity, 'receipt_date', event.receipt_date,
          'source', event.source, 'invoice_id', event.invoice_id, 'line_id', event.line_id
        ) order by event.id) events
        from public.billing_stock_movement_events event
        where event.catalog_item_id = item.id and event.business_id = p_business_id
      ) history
      where item.business_id = p_business_id and item.owner_user_id = p_owner_id
        and item.item_type = 'product' and item.stock_quantity is not null
        and exists (select 1 from public.billing_stock_movement_events e
          where e.business_id = p_business_id and e.catalog_item_id = item.id and e.receipt_date is not null)
        and (coalesce(p_filters->>'query', '') = '' or strpos(lower(concat_ws(' ', item.name, item.brand,
          item.design, item.size, item.category, item.sku, item.barcode, item.hsn_sac)), lower(p_filters->>'query')) > 0)
        and (coalesce(p_filters->>'brand', '') = '' or item.brand = p_filters->>'brand')
        and (coalesce(p_filters->>'design', '') = '' or item.design = p_filters->>'design')
        and (coalesce(p_filters->>'size', '') = '' or item.size = p_filters->>'size')
        and (coalesce(p_filters->>'category', '') = '' or item.category = p_filters->>'category')
        and item.custom_values @> coalesce(p_filters->'custom', '{}'::jsonb)
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.perklyn_journal_stock_balance(), public.perklyn_journal_stock_line(),
  public.perklyn_journal_stock_credit(),
  public.perklyn_write_dated_catalog(jsonb, bigint, uuid, text, boolean),
  public.perklyn_stock_movement_snapshot(bigint, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.perklyn_write_dated_catalog(jsonb, bigint, uuid, text, boolean),
  public.perklyn_stock_movement_snapshot(bigint, uuid, jsonb) to service_role;

commit;
