alter table public.billing_invoices
  add column coupon_claim_code text,
  add column coupon_discount_paise bigint not null default 0,
  add constraint billing_invoices_coupon_discount_check
    check ((coupon_claim_code is null and coupon_discount_paise = 0)
      or (coupon_claim_code is not null and coupon_discount_paise > 0 and coupon_discount_paise <= cart_discount_paise));

create unique index billing_invoices_coupon_claim_idx on public.billing_invoices(coupon_claim_code)
  where coupon_claim_code is not null;

create function public.perklyn_issue_reward_claim(p_membership text, p_expected jsonb, p_updated jsonb, p_key text, p_claim jsonb)
returns boolean language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  update public.kv_store_3a123995 set value = p_updated where key = p_membership and value = p_expected;
  if not found then return false; end if;
  insert into public.kv_store_3a123995(key,value) values (p_key,p_claim);
  return true;
end $$;

create function public.perklyn_verify_ordinary_claim(p_code text, p_business_id bigint, p_owner_id uuid)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  claim jsonb;
begin
  update public.kv_store_3a123995
    set value = value || jsonb_build_object('status','verified','verifiedAt',clock_timestamp())
    where key = 'claim:' || p_code and value->>'status' = 'pending'
      and value->>'ownerId' = p_owner_id::text and value->>'businessId' = p_business_id::text
      and value->>'coupon' is null and (value->>'expiresAt')::timestamptz > clock_timestamp()
    returning value into claim;
  return claim;
end $$;

create function public.perklyn_finalize_coupon_invoice(
  p_business_id bigint, p_owner_user_id uuid, p_invoice jsonb, p_items jsonb,
  p_payments jsonb, p_membership_key text, p_activity jsonb,
  p_code text, p_coupon jsonb, p_discount bigint, p_pay_later boolean
) returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  claim jsonb;
  result jsonb;
  invoice public.billing_invoices%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_business_id::text || ':' || (p_invoice->>'idempotency_key'), 0));
  select * into invoice from public.billing_invoices
    where business_id = p_business_id and owner_user_id = p_owner_user_id
      and idempotency_key = (p_invoice->>'idempotency_key')::uuid;
  if found then
    if invoice.coupon_claim_code is distinct from p_code then raise exception 'Coupon does not match the saved invoice.'; end if;
    return jsonb_build_object('invoice', to_jsonb(invoice), 'duplicate', true);
  end if;

  select value into claim from public.kv_store_3a123995 where key = 'claim:' || p_code for update;
  if claim is null or claim->>'status' is distinct from 'pending'
    or claim->>'businessId' is distinct from p_business_id::text
    or claim->>'ownerId' is distinct from p_owner_user_id::text
    or claim->'coupon' is distinct from p_coupon
    or coalesce((claim->>'expiresAt')::timestamptz <= clock_timestamp(), true)
    or p_membership_key is distinct from ('pending:' || regexp_replace(claim->>'phone', '[^0-9]', '', 'g') || ':' || p_business_id)
    or regexp_replace(p_invoice->>'customer_phone', '[^0-9]', '', 'g') is distinct from regexp_replace(claim->>'phone', '[^0-9]', '', 'g')
    or p_invoice->>'transaction_type' is distinct from 'sale'
    or p_discount <= 0 or p_discount > (p_invoice->>'cart_discount_paise')::bigint
    or exists (select 1 from jsonb_array_elements(p_items) item where item->>'line_type' = 'return')
  then raise exception 'Coupon is no longer valid for this checkout.'; end if;

  if p_pay_later then
    result := public.perklyn_finalize_split_pay_later_invoice(p_business_id,p_owner_user_id,p_invoice,p_items,p_payments,p_membership_key,p_activity);
  else
    result := public.perklyn_finalize_billing_invoice(p_business_id,p_owner_user_id,p_invoice,p_items,p_payments,p_membership_key,p_activity);
  end if;
  if (result->>'duplicate')::boolean then
    if result->'invoice'->>'coupon_claim_code' is distinct from p_code then raise exception 'Coupon does not match the saved invoice.'; end if;
    return result;
  end if;
  perform 1 from public.kv_store_3a123995
    where key = p_membership_key and value->>'ownerId' = p_owner_user_id::text for share;
  if not found then raise exception 'The selected loyalty customer is no longer connected to this business.'; end if;
  update public.billing_invoices set coupon_claim_code = p_code, coupon_discount_paise = p_discount
    where id = (p_invoice->>'id')::uuid returning * into strict invoice;
  update public.kv_store_3a123995
    set value = claim || jsonb_build_object('status','verified','verifiedAt',clock_timestamp(),'invoiceId',invoice.id)
    where key = 'claim:' || p_code;
  return jsonb_set(result, '{invoice}', to_jsonb(invoice));
end $$;

revoke all on function public.perklyn_issue_reward_claim(text,jsonb,jsonb,text,jsonb),
  public.perklyn_verify_ordinary_claim(text,bigint,uuid),
  public.perklyn_finalize_coupon_invoice(bigint,uuid,jsonb,jsonb,jsonb,text,jsonb,text,jsonb,bigint,boolean)
  from public, anon, authenticated;
grant execute on function public.perklyn_issue_reward_claim(text,jsonb,jsonb,text,jsonb),
  public.perklyn_verify_ordinary_claim(text,bigint,uuid),
  public.perklyn_finalize_coupon_invoice(bigint,uuid,jsonb,jsonb,jsonb,text,jsonb,text,jsonb,bigint,boolean)
  to service_role;
