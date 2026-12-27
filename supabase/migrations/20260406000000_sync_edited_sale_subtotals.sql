-- The invoice editor predates the separate purchase and return subtotals.
-- A sale without returns has the same gross amount in both subtotal columns.
create function public.perklyn_sync_edited_sale_subtotals()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.purchase_subtotal_paise := new.subtotal_paise;
  return new;
end;
$$;

revoke all on function public.perklyn_sync_edited_sale_subtotals() from public, anon, authenticated;

create trigger perklyn_sync_edited_sale_subtotals
before update of subtotal_paise on public.billing_invoices
for each row
when (new.transaction_type = 'sale' and new.return_subtotal_paise = 0)
execute function public.perklyn_sync_edited_sale_subtotals();
