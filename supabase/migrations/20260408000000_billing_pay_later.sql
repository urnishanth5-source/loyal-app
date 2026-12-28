alter table public.billing_invoices
  add column pay_later boolean not null default false,
  add column pay_later_paid_at timestamptz,
  add constraint billing_invoices_pay_later_check
    check ((pay_later or pay_later_paid_at is null) and (not pay_later or (total_paise > 0 and transaction_type = 'sale' and return_subtotal_paise = 0)));

create index billing_invoices_outstanding_idx
on public.billing_invoices (business_id, created_at desc, id desc)
where pay_later and pay_later_paid_at is null;

create function public.perklyn_preserve_pay_later_invoice() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if old.pay_later then raise exception 'Pay Later bills cannot be deleted'; end if;
  return old;
end
$$;
create trigger perklyn_preserve_pay_later_invoice before delete on public.billing_invoices
for each row execute function public.perklyn_preserve_pay_later_invoice();
revoke all on function public.perklyn_preserve_pay_later_invoice() from public, anon, authenticated;

-- Reuse the normal stock, numbering, and loyalty transaction, but write no payment row.
create function public.perklyn_finalize_pay_later_invoice(
  p_business_id bigint, p_owner_user_id uuid, p_invoice jsonb, p_items jsonb,
  p_membership_key text, p_activity jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  result jsonb;
  invoice public.billing_invoices%rowtype;
begin
  if coalesce((p_invoice->>'total_paise')::bigint, 0) <= 0
    or p_invoice->>'transaction_type' is distinct from 'sale'
    or exists (select 1 from jsonb_array_elements(p_items) item where item->>'line_type' = 'return') then
    raise exception 'Pay Later is only available for sales with a positive total and no returns';
  end if;
  result := public.perklyn_finalize_billing_invoice(
    p_business_id, p_owner_user_id, p_invoice, p_items, '[]'::jsonb, p_membership_key, p_activity
  );
  if (result->>'duplicate')::boolean then return result; end if;
  update public.billing_invoices set pay_later = true
    where id = (p_invoice->>'id')::uuid and business_id = p_business_id and owner_user_id = p_owner_user_id
    returning * into strict invoice;
  return jsonb_set(result, '{invoice}', to_jsonb(invoice));
end
$$;

create function public.perklyn_settle_pay_later_invoice(
  p_business_id bigint, p_owner_user_id uuid, p_invoice_id uuid,
  p_payment_id uuid, p_mode text, p_reference text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  invoice public.billing_invoices%rowtype;
  settled_at timestamptz := statement_timestamp();
  headers jsonb := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb;
begin
  if headers ? 'x-perklyn-worker-session' then raise exception 'Only an owner can record payment'; end if;
  if p_mode is null or p_mode not in ('cash', 'upi', 'card') then raise exception 'Select a valid payment method'; end if;
  select * into invoice from public.billing_invoices
    where id = p_invoice_id and business_id = p_business_id and owner_user_id = p_owner_user_id for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if not invoice.pay_later then return jsonb_build_object('outcome', 'not_deferred'); end if;
  if invoice.pay_later_paid_at is not null then return jsonb_build_object('outcome', 'already_paid'); end if;
  insert into public.billing_payments (id, invoice_id, payment_mode, amount_paise, reference, created_at)
    values (p_payment_id, invoice.id, p_mode, invoice.total_paise, nullif(left(trim(p_reference), 120), ''), settled_at);
  update public.billing_invoices set pay_later_paid_at = settled_at where id = invoice.id returning * into invoice;
  return jsonb_build_object('outcome', 'paid', 'invoice', to_jsonb(invoice));
end
$$;

revoke all on function public.perklyn_finalize_pay_later_invoice(bigint, uuid, jsonb, jsonb, text, jsonb),
  public.perklyn_settle_pay_later_invoice(bigint, uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.perklyn_finalize_pay_later_invoice(bigint, uuid, jsonb, jsonb, text, jsonb),
  public.perklyn_settle_pay_later_invoice(bigint, uuid, uuid, uuid, text, text) to service_role;
