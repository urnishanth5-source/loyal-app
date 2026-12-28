begin;

do $$
declare
  business bigint := 90409001;
  owner_id uuid := gen_random_uuid();
  bill_id uuid := gen_random_uuid();
  upfront_id uuid := gen_random_uuid();
  settlement_id uuid := gen_random_uuid();
  member_key text := 'pending:1234567890:90409001';
  payload jsonb;
  upfront jsonb;
  result jsonb;
begin
  insert into kv_store_3a123995(key, value) values (member_key, '{"points":4}');
  payload := jsonb_build_object('id', bill_id, 'idempotency_key', gen_random_uuid(), 'invoice_prefix', 'SPLIT',
    'fiscal_year', '2026', 'place_of_supply_code', '33', 'subtotal_paise', 12000, 'purchase_subtotal_paise', 12000,
    'return_subtotal_paise', 0, 'line_discount_paise', 0, 'cart_discount_paise', 0, 'taxable_paise', 12000,
    'cgst_paise', 0, 'sgst_paise', 0, 'igst_paise', 0, 'total_paise', 12000, 'transaction_type', 'sale',
    'points_per_rupee_snapshot', 1, 'points_awarded', 120, 'seller_snapshot', '{}'::jsonb);
  upfront := jsonb_build_array(jsonb_build_object('id', upfront_id, 'payment_mode', 'cash', 'amount_paise', 5000));
  begin
    perform perklyn_finalize_split_pay_later_invoice(business, owner_id, payload, '[]',
      jsonb_build_array(jsonb_build_object('id', upfront_id, 'payment_mode', 'cash', 'amount_paise', 12000)), member_key, '{}');
    raise exception 'Accepted a split without a balance';
  exception when raise_exception then
    if sqlerrm <> 'Pay Later requires a balance remaining after upfront payments' then raise; end if;
  end;
  result := perklyn_finalize_split_pay_later_invoice(business, owner_id, payload, '[]', upfront, member_key, '{}');
  if result->'invoice'->>'pay_later_amount_paise' is distinct from '7000'
    or result->'invoice'->>'total_paise' is distinct from '12000'
    or result->>'balance' is distinct from '124'
    or (select sum(amount_paise) from billing_payments where invoice_id = bill_id) is distinct from 5000
    then raise exception 'Upfront payment, total sale, balance, or points not recorded correctly'; end if;
  result := perklyn_finalize_split_pay_later_invoice(business, owner_id, payload, '[]', upfront, member_key, '{}');
  if result->>'duplicate' is distinct from 'true' then raise exception 'Repeated split checkout inserted another sale'; end if;
  result := perklyn_settle_pay_later_invoice(business, owner_id, bill_id, settlement_id, 'upi', 'settlement');
  if result->>'outcome' is distinct from 'paid'
    or result->'invoice'->>'pay_later_payment_id' is distinct from settlement_id::text
    or not exists (select from billing_payments where invoice_id = bill_id and amount_paise = 7000 and id = settlement_id)
    or not exists (select from billing_payments where invoice_id = bill_id and amount_paise = 5000 and id = upfront_id)
    or (select value->>'points' from kv_store_3a123995 where key = member_key) is distinct from '124'
    then raise exception 'Settlement must preserve upfront payment and points, and collect only the outstanding balance'; end if;
  if perklyn_settle_pay_later_invoice(business, owner_id, bill_id, gen_random_uuid(), 'card', 'retry')->>'outcome' is distinct from 'already_paid'
    or (select count(*) from billing_payments where invoice_id = bill_id) <> 2
    then raise exception 'Split settlement double-recorded payment'; end if;
end
$$;

rollback;
