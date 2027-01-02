begin;

do $$
#variable_conflict use_variable
declare
  owner_id uuid := '97000000-0000-0000-0000-000000000001';
  item_id uuid := '97000000-0000-0000-0000-000000000002';
  undated_id uuid := '97000000-0000-0000-0000-000000000003';
  invoice_id uuid := '97000000-0000-0000-0000-000000000004';
  line_id uuid := '97000000-0000-0000-0000-000000000005';
  note_id uuid := '97000000-0000-0000-0000-000000000006';
  test_business bigint := 97000001;
  input jsonb;
  snapshot jsonb;
  today date := (clock_timestamp() at time zone 'Asia/Kolkata')::date;
begin
  input := jsonb_build_object(
    'id', item_id, 'business_id', test_business, 'owner_user_id', owner_id,
    'item_type', 'product', 'name', 'Journal shirt', 'brand', 'Example', 'hsn_sac', '6109',
    'unit', 'unit', 'price_paise', 10000, 'gst_rate_bps', 500,
    'price_includes_tax', true, 'stock_quantity', 12.125, 'custom_values', '{"Color":"Blue"}'::jsonb,
    'discount_type', 'none', 'discount_value', 0, 'active', true, 'updated_at', now()
  );
  perform public.perklyn_write_dated_catalog(jsonb_build_array(input), test_business, owner_id, 'manual', false);
  perform public.perklyn_write_dated_catalog(jsonb_build_array(input || jsonb_build_object('id', undated_id)), test_business, owner_id, 'excel', false);
  perform public.perklyn_write_dated_catalog(jsonb_build_array(input || jsonb_build_object(
    'stock_quantity', 15.125, 'stock_added_date', today - 3
  )), test_business, owner_id, 'excel', true);
  perform public.perklyn_write_dated_catalog(jsonb_build_array(input || jsonb_build_object(
    'stock_quantity', 15.125, 'price_paise', 12500, 'stock_added_date', today - 4
  )), test_business, owner_id, 'excel', true);

  if (select count(*) from public.billing_stock_movement_events e where e.catalog_item_id = item_id and receipt_date is not null) <> 2
    or not exists (select 1 from public.billing_stock_movement_events e
      where e.catalog_item_id = item_id and e.source = 'excel' and e.quantity = 3 and e.receipt_date = today - 3)
    or exists (select 1 from public.billing_stock_movement_events e where e.catalog_item_id = undated_id and receipt_date is not null)
  then raise exception 'Dated receipts were not recorded correctly'; end if;

  insert into public.billing_invoices (
    id, business_id, owner_user_id, invoice_number, fiscal_year, place_of_supply_code,
    subtotal_paise, line_discount_paise, cart_discount_paise, taxable_paise,
    cgst_paise, sgst_paise, igst_paise, total_paise, points_per_rupee_snapshot, seller_snapshot, idempotency_key
  ) values (invoice_id, test_business, owner_id, 'STOCK-MOVEMENT-TEST', '2026', '29', 50000, 0, 0, 50000,
    0, 0, 0, 50000, 0, '{}', gen_random_uuid());
  insert into public.billing_invoice_items (
    id, invoice_id, catalog_item_id, line_number, item_type, name, hsn_sac, unit, quantity, unit_price_paise,
    price_includes_tax, gst_rate_bps, gross_before_discount_paise, line_discount_paise, allocated_cart_discount_paise,
    taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise
  ) values (line_id, invoice_id, item_id, 1, 'product', 'Journal shirt', '6109', 'unit', 5, 10000,
    true, 500, 50000, 0, 0, 50000, 0, 0, 0, 50000);
  insert into public.billing_credit_notes (
    id, invoice_id, business_id, owner_user_id, credit_note_number, fiscal_year, reason,
    subtotal_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise,
    points_reversal_requested, refund_mode, idempotency_key
  ) values (note_id, invoice_id, test_business, owner_id, 'STOCK-MOVEMENT-CREDIT', '2026', 'test',
    20000, 20000, 0, 0, 0, 20000, 0, 'cash', gen_random_uuid());
  insert into public.billing_credit_note_items (
    id, credit_note_id, invoice_item_id, quantity, subtotal_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise
  ) values (gen_random_uuid(), note_id, line_id, 2, 20000, 20000, 0, 0, 0, 20000);

  if (select stock_quantity from public.billing_catalog_items where id = item_id) <> 12.125 then
    raise exception 'Stock deduction/restoration changed';
  end if;
  if not exists (select 1 from public.billing_stock_movement_events e
    where e.catalog_item_id = item_id and e.kind = 'purchase' and e.line_id = line_id and e.quantity = 5)
    or not exists (select 1 from public.billing_stock_movement_events e
      where e.catalog_item_id = item_id and e.kind = 'credit' and e.line_id = line_id and e.quantity = 2)
  then raise exception 'Sale or credit metadata was not recorded'; end if;

  snapshot := public.perklyn_stock_movement_snapshot(test_business, owner_id, '{"query":"shirt","custom":{"Color":"Blue"}}');
  if jsonb_array_length(snapshot->'products') <> 1 or
    jsonb_array_length(public.perklyn_stock_movement_snapshot(test_business + 1, owner_id, '{}')->'products') <> 0 or
    jsonb_array_length(public.perklyn_stock_movement_snapshot(test_business, gen_random_uuid(), '{}')->'products') <> 0
  then raise exception 'Snapshot filtering/business isolation failed'; end if;
  if has_function_privilege('authenticated', 'public.perklyn_stock_movement_snapshot(bigint, uuid, jsonb)', 'execute')
    or has_function_privilege('anon', 'public.perklyn_write_dated_catalog(jsonb, bigint, uuid, text, boolean)', 'execute')
  then raise exception 'Unexpected direct journal access'; end if;
end;
$$;

rollback;
