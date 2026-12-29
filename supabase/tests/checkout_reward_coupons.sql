begin;

do $$
declare
  business bigint := 90411001;
  owner_id uuid := gen_random_uuid();
  bill_id uuid := gen_random_uuid();
  member_key text := 'pending:1234567890:90411001';
  claim jsonb;
  coupon jsonb := '{"type":"fixed","value":2000}';
  payload jsonb;
  upfront jsonb := jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'payment_mode','cash','amount_paise',4000));
  result jsonb;
begin
  insert into kv_store_3a123995(key,value) values (member_key,jsonb_build_object('points',50,'ownerId',owner_id));
  claim := jsonb_build_object('businessId',business,'ownerId',owner_id,'phone','1234567890',
    'status','pending','expiresAt',clock_timestamp() + interval '1 hour');
  if not perklyn_issue_reward_claim(member_key,jsonb_build_object('points',50,'ownerId',owner_id),
    jsonb_build_object('points',40,'ownerId',owner_id),'claim:BC123DEF',claim || jsonb_build_object('coupon',coupon))
    then raise exception 'Could not issue coupon and deduct points'; end if;
  insert into kv_store_3a123995(key,value) values
    ('claim:AB123DEF',claim), ('claim:CD123DEF',claim || jsonb_build_object('expiresAt',clock_timestamp() - interval '1 hour')),
    ('claim:DE123DEF',claim || jsonb_build_object('coupon',coupon,'expiresAt',clock_timestamp() - interval '1 hour'));
  if perklyn_verify_ordinary_claim('AB123DEF',business + 1,owner_id) is not null
    or perklyn_verify_ordinary_claim('CD123DEF',business,owner_id) is not null
    or perklyn_verify_ordinary_claim('BC123DEF',business,owner_id) is not null
    then raise exception 'Ordinary verification accepted an ineligible claim'; end if;
  result := perklyn_verify_ordinary_claim('AB123DEF',business,owner_id);
  if result->>'status' is distinct from 'verified' or perklyn_verify_ordinary_claim('AB123DEF',business,owner_id) is not null
    or exists (select 1 from billing_invoices where business_id = business)
    then raise exception 'Ordinary claim should be verified exactly once without an invoice'; end if;

  payload := jsonb_build_object('id',bill_id,'idempotency_key',gen_random_uuid(),'invoice_prefix','COUPON',
    'fiscal_year','2026','place_of_supply_code','33','customer_phone','1234567890','subtotal_paise',12000,'purchase_subtotal_paise',12000,
    'return_subtotal_paise',0,'line_discount_paise',0,'cart_discount_paise',3000,'taxable_paise',9000,
    'cgst_paise',0,'sgst_paise',0,'igst_paise',0,'total_paise',9000,'transaction_type','sale',
    'points_per_rupee_snapshot',1,'points_awarded',90,'seller_snapshot','{}'::jsonb);

  begin
    perform perklyn_finalize_coupon_invoice(business,owner_id,payload,'[]',upfront,member_key,'{}','DE123DEF',coupon,2000,true);
    raise exception 'Accepted an expired coupon';
  exception when raise_exception then
    if sqlerrm <> 'Coupon is no longer valid for this checkout.' then raise; end if;
  end;
  begin
    perform perklyn_finalize_coupon_invoice(business,owner_id,payload,'[]',upfront,'pending:000:90411001','{}','BC123DEF',coupon,2000,true);
    raise exception 'Accepted the wrong loyalty customer';
  exception when raise_exception then
    if sqlerrm <> 'Coupon is no longer valid for this checkout.' then raise; end if;
  end;
  begin
    perform perklyn_finalize_coupon_invoice(business,owner_id,payload,'[{"line_type":"purchase"},{"line_type":"return"}]',upfront,member_key,'{}','BC123DEF',coupon,2000,false);
    raise exception 'Accepted a mixed bill';
  exception when raise_exception then
    if sqlerrm <> 'Coupon is no longer valid for this checkout.' then raise; end if;
  end;
  begin
    perform perklyn_finalize_coupon_invoice(business,owner_id,payload,'[]','[{}]',member_key,'{}','BC123DEF',coupon,2000,false);
    raise exception 'Invalid payment did not fail the sale';
  exception when not_null_violation then null;
  end;
  if (select value->>'status' from kv_store_3a123995 where key = 'claim:BC123DEF') <> 'pending'
    or exists (select 1 from billing_invoices where id = bill_id)
    then raise exception 'Failed sale changed the coupon or persisted a bill'; end if;

  result := perklyn_finalize_coupon_invoice(business,owner_id,payload,'[]',upfront,member_key,'{}','BC123DEF',coupon,2000,true);
  if result->'invoice'->>'coupon_discount_paise' is distinct from '2000'
    or result->'invoice'->>'pay_later_amount_paise' is distinct from '5000'
    or result->>'balance' is distinct from '130'
    or (select value->>'invoiceId' from kv_store_3a123995 where key = 'claim:BC123DEF') is distinct from bill_id::text
    then raise exception 'Coupon, loyalty points, or split balance not saved correctly'; end if;
  result := perklyn_finalize_coupon_invoice(business,owner_id,payload,'[]',upfront,member_key,'{}','BC123DEF',coupon,2000,true);
  if result->>'duplicate' is distinct from 'true' then raise exception 'Retry must return the saved coupon invoice'; end if;
  begin
    perform perklyn_finalize_coupon_invoice(business,owner_id,
      payload || jsonb_build_object('id',gen_random_uuid(),'idempotency_key',gen_random_uuid()),
      '[]',upfront,member_key,'{}','BC123DEF',coupon,2000,true);
    raise exception 'Coupon was redeemed twice';
  exception when raise_exception then
    if sqlerrm <> 'Coupon is no longer valid for this checkout.' then raise; end if;
  end;
end
$$;

rollback;
