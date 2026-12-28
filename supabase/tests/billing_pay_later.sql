begin;

do $$
declare
  business bigint := 90408001;
  owner_id uuid := gen_random_uuid();
  bill_id uuid := gen_random_uuid();
  member_key text := 'pending:1234567890:90408001';
  payload jsonb;
  items jsonb;
  saved jsonb;
  settled jsonb;
begin
  insert into kv_store_3a123995(key, value) values (member_key, '{"points":5}');
  payload := jsonb_build_object('id', bill_id, 'idempotency_key', gen_random_uuid(), 'invoice_prefix', 'LATER',
    'fiscal_year', '2026', 'place_of_supply_code', '33', 'subtotal_paise', 10000, 'purchase_subtotal_paise', 10000,
    'return_subtotal_paise', 0, 'line_discount_paise', 0, 'cart_discount_paise', 0, 'taxable_paise', 10000,
    'cgst_paise', 0, 'sgst_paise', 0, 'igst_paise', 0, 'total_paise', 10000, 'transaction_type', 'sale',
    'points_per_rupee_snapshot', 1, 'points_awarded', 100, 'seller_snapshot', '{}'::jsonb);
  items := jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'catalog_item_id', '', 'line_type', 'purchase',
    'line_number', 1, 'item_type', 'service', 'name', 'Service', 'hsn_sac', '', 'unit', 'each', 'quantity', 1,
    'unit_price_paise', 10000, 'price_includes_tax', true, 'gst_rate_bps', 0, 'gross_before_discount_paise', 10000,
    'line_discount_paise', 0, 'allocated_cart_discount_paise', 0, 'taxable_paise', 10000, 'cgst_paise', 0,
    'sgst_paise', 0, 'igst_paise', 0, 'total_paise', 10000));
  saved := perklyn_finalize_pay_later_invoice(business, owner_id, payload, items, member_key, '{}'::jsonb);
  if (saved->'invoice'->>'pay_later') is distinct from 'true' or (saved->>'balance')::int is distinct from 105
    or saved->'invoice'->>'total_paise' is distinct from '10000'
    or exists (select from billing_payments where invoice_id = bill_id) then
    raise exception 'Pay Later sale did not record totals and points without a payment';
  end if;
  saved := perklyn_finalize_pay_later_invoice(business, owner_id, payload, items, member_key, '{}'::jsonb);
  if (saved->>'duplicate') is distinct from 'true' then raise exception 'Duplicate invoice was not prevented'; end if;
  if (perklyn_settle_pay_later_invoice(business, gen_random_uuid(), bill_id, gen_random_uuid(), 'upi', 'ref')->>'outcome')
    is distinct from 'not_found' then raise exception 'Unrelated owner could settle invoice'; end if;
  perform set_config('request.headers', '{"x-perklyn-worker-session":"test"}', true);
  begin
    perform perklyn_settle_pay_later_invoice(business, owner_id, bill_id, gen_random_uuid(), 'upi', 'ref');
    raise exception 'Worker settlement was accepted';
  exception when raise_exception then
    if sqlerrm <> 'Only an owner can record payment' then raise; end if;
  end;
  perform set_config('request.headers', '{}', true);
  settled := perklyn_settle_pay_later_invoice(business, owner_id, bill_id, gen_random_uuid(), 'upi', 'ref');
  if (settled->>'outcome') is distinct from 'paid' or settled->'invoice'->>'pay_later_paid_at' is null
    or not exists (select from billing_payments where invoice_id = bill_id and amount_paise = 10000 and payment_mode = 'upi')
    or (select value->>'points' from kv_store_3a123995 where key = member_key) is distinct from '105' then
    raise exception 'Payment not recorded correctly or loyalty points changed';
  end if;
  if (perklyn_settle_pay_later_invoice(business, owner_id, bill_id, gen_random_uuid(), 'cash', '')->>'outcome')
    is distinct from 'already_paid' or (select count(*) from billing_payments where invoice_id = bill_id) <> 1 then
    raise exception 'Duplicate settlement was not prevented';
  end if;
  if has_function_privilege('authenticated', 'public.perklyn_settle_pay_later_invoice(bigint,uuid,uuid,uuid,text,text)', 'execute') then
    raise exception 'Browser roles can access the settlement RPC directly';
  end if;
end
$$;

rollback;
