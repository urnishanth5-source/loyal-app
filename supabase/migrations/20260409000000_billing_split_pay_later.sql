alter table public.billing_invoices
  add column pay_later_amount_paise bigint,
  add column pay_later_payment_id uuid,
  add constraint billing_invoices_pay_later_amount_check
    check (pay_later_amount_paise is null or (pay_later and pay_later_amount_paise > 0 and pay_later_amount_paise <= total_paise)),
  add constraint billing_invoices_pay_later_payment_check
    check (pay_later_payment_id is null or (pay_later and pay_later_paid_at is not null));

-- A null deferred amount denotes a legacy fully deferred bill.
create function public.perklyn_finalize_split_pay_later_invoice(
  p_business_id bigint, p_owner_user_id uuid, p_invoice jsonb, p_items jsonb,
  p_payments jsonb, p_membership_key text, p_activity jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  result jsonb;
  invoice public.billing_invoices%rowtype;
  amount_due bigint;
begin
  if coalesce((p_invoice->>'total_paise')::bigint, 0) <= 0
    or p_invoice->>'transaction_type' is distinct from 'sale'
    or exists (select 1 from jsonb_array_elements(p_items) item where item->>'line_type' = 'return') then
    raise exception 'Pay Later is only available for sales with a positive total and no returns';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_payments) payment
    where coalesce(payment->>'payment_mode', '') not in ('cash', 'upi', 'card')
      or coalesce((payment->>'amount_paise')::bigint, 0) <= 0
  ) then raise exception 'Add valid upfront payments'; end if;
  select (p_invoice->>'total_paise')::bigint - coalesce(sum((payment->>'amount_paise')::bigint), 0)
    into amount_due from jsonb_array_elements(p_payments) payment;
  if amount_due <= 0 then raise exception 'Pay Later requires a balance remaining after upfront payments'; end if;

  result := public.perklyn_finalize_billing_invoice(
    p_business_id, p_owner_user_id, p_invoice, p_items, p_payments, p_membership_key, p_activity
  );
  if (result->>'duplicate')::boolean then return result; end if;
  update public.billing_invoices set pay_later = true, pay_later_amount_paise = amount_due
    where id = (p_invoice->>'id')::uuid and business_id = p_business_id and owner_user_id = p_owner_user_id
    returning * into strict invoice;
  return jsonb_set(result, '{invoice}', to_jsonb(invoice));
end
$$;

create or replace function public.perklyn_settle_pay_later_invoice(
  p_business_id bigint, p_owner_user_id uuid, p_invoice_id uuid,
  p_payment_id uuid, p_mode text, p_reference text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  invoice public.billing_invoices%rowtype;
  settled_at timestamptz := statement_timestamp();
  amount_due bigint;
  headers jsonb := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb;
begin
  if headers ? 'x-perklyn-worker-session' then raise exception 'Only an owner can record payment'; end if;
  if p_mode is null or p_mode not in ('cash', 'upi', 'card') then raise exception 'Select a valid payment method'; end if;
  select * into invoice from public.billing_invoices
    where id = p_invoice_id and business_id = p_business_id and owner_user_id = p_owner_user_id for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if not invoice.pay_later then return jsonb_build_object('outcome', 'not_deferred'); end if;
  if invoice.pay_later_paid_at is not null then return jsonb_build_object('outcome', 'already_paid'); end if;

  amount_due := coalesce(invoice.pay_later_amount_paise, invoice.total_paise);
  insert into public.billing_payments (id, invoice_id, payment_mode, amount_paise, reference, created_at)
    values (p_payment_id, invoice.id, p_mode, amount_due, nullif(left(trim(p_reference), 120), ''), settled_at);
  update public.billing_invoices set pay_later_paid_at = settled_at, pay_later_payment_id = p_payment_id
    where id = invoice.id returning * into invoice;
  return jsonb_build_object('outcome', 'paid', 'invoice', to_jsonb(invoice));
end
$$;

revoke all on function public.perklyn_finalize_split_pay_later_invoice(bigint, uuid, jsonb, jsonb, jsonb, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.perklyn_finalize_split_pay_later_invoice(bigint, uuid, jsonb, jsonb, jsonb, text, jsonb)
  to service_role;
