begin;

do $$
<<billing_edit_sale>>
declare
  business bigint := 90406001;
  owner_id uuid := gen_random_uuid();
  invoice_id uuid := gen_random_uuid();
  added_item_id uuid := gen_random_uuid();
  member_phone text := '919876543210';
  member_key text := 'pending:' || member_phone || ':' || business;
  membership_before jsonb := '{"points":5,"updatedAt":"2026-04-01T00:00:00Z"}';
  saved jsonb;
begin
  insert into kv_store_3a123995(key,value) values(member_key,membership_before);
  insert into billing_catalog_items(id,business_id,owner_user_id,item_type,name,hsn_sac,unit,price_paise,gst_rate_bps,stock_quantity)
    values(added_item_id,business,owner_id,'product','Added product','0','each',5000,0,8);
  insert into billing_invoices(id,business_id,owner_user_id,invoice_number,fiscal_year,place_of_supply_code,
    subtotal_paise,purchase_subtotal_paise,line_discount_paise,cart_discount_paise,taxable_paise,cgst_paise,sgst_paise,igst_paise,
    total_paise,points_per_rupee_snapshot,points_awarded,customer_phone,seller_snapshot,idempotency_key)
    values(invoice_id,business,owner_id,'INV-EDIT-01','2026','01',10000,10000,0,0,10000,0,0,0,10000,1,100,member_phone,'{}',gen_random_uuid());
  insert into billing_payments(id,invoice_id,payment_mode,amount_paise) values(gen_random_uuid(),invoice_id,'cash',10000);
  insert into billing_invoice_items(id,invoice_id,line_number,item_type,name,hsn_sac,unit,quantity,unit_price_paise,price_includes_tax,
    gst_rate_bps,gross_before_discount_paise,line_discount_paise,allocated_cart_discount_paise,taxable_paise,cgst_paise,sgst_paise,igst_paise,total_paise)
    values(gen_random_uuid(),invoice_id,1,'service','Existing service','0','each',1,10000,true,0,10000,0,0,10000,0,0,0,10000);

  saved := perklyn_update_billing_invoice(business,owner_id,invoice_id,
    (select jsonb_agg(to_jsonb(item) || '{"allocated_cart_discount_paise":5000,"taxable_paise":5000,"total_paise":5000}')
      from billing_invoice_items item where item.invoice_id=billing_edit_sale.invoice_id)
    || jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'catalog_item_id',added_item_id,'line_number',2,
      'item_type','product','name','Added product','hsn_sac','0','unit','each','quantity',1,
      'unit_price_paise',5000,'price_includes_tax',true,'gst_rate_bps',0,'gross_before_discount_paise',5000,
      'line_discount_paise',0,'allocated_cart_discount_paise',2500,'taxable_paise',2500,'cgst_paise',0,'sgst_paise',0,'igst_paise',0,'total_paise',2500)),
    '{"subtotal_paise":15000,"line_discount_paise":0,"cart_discount_paise":7500,"taxable_paise":7500,"cgst_paise":0,"sgst_paise":0,"igst_paise":0,"total_paise":7500}',100);

  if saved->>'invoice_number' <> 'INV-EDIT-01' or (saved->>'purchase_subtotal_paise')::int <> 15000 or (saved->>'total_paise')::int <> 7500
    then raise exception 'Edit did not retain the bill number and update its totals'; end if;
  if saved->>'customer_phone' is distinct from member_phone or (saved->>'points_awarded')::int is distinct from 100
    or (select value from kv_store_3a123995 where key = member_key) is distinct from membership_before
    then raise exception 'Editing a customer bill changed the customer or loyalty points'; end if;
  if not exists(select 1 from billing_invoice_items item where item.invoice_id=billing_edit_sale.invoice_id and item.catalog_item_id=added_item_id)
    or not exists(select 1 from billing_payments payment where payment.invoice_id=billing_edit_sale.invoice_id and payment.amount_paise=7500)
    or not exists(select 1 from billing_catalog_items item where item.id=added_item_id and item.stock_quantity=7)
    then raise exception 'Edited bill items, recorded payment, or stock are inconsistent'; end if;
end $$;

rollback;
