begin;

do $$
declare
  owner_a uuid := gen_random_uuid();
  owner_b uuid := gen_random_uuid();
  business_a bigint := 90304051;
  business_b bigint := 90304052;
  session_a uuid := gen_random_uuid();
  operation_a uuid := gen_random_uuid();
  revision_a uuid := gen_random_uuid();
  item_id uuid := gen_random_uuid();
  invoice_id uuid := gen_random_uuid();
  stock_before numeric;
  rejected boolean;
  test_details jsonb;
  n int;
begin
  if has_table_privilege('anon','public.business_worker_access','select') or
    has_table_privilege('authenticated','public.business_worker_sessions','select') or
    has_table_privilege('authenticated','public.business_worker_activity','insert') or
    has_table_privilege('service_role','public.business_worker_activity','update,delete,truncate') or
    has_function_privilege('authenticated','public.perklyn_worker_save_member(uuid,bigint,text,jsonb,jsonb,jsonb,jsonb)','execute')
    then raise exception 'Public roles must not access worker secrets or write history'; end if;
  for n in 1..10 loop
    if not perklyn_worker_login_limit('test-worker-ip','test-worker-login') then raise exception 'Rate limit fired too early'; end if;
  end loop;
  if perklyn_worker_login_limit('test-worker-other-ip','test-worker-login') then raise exception 'Business login limit did not follow login across IPs'; end if;

  insert into kv_store_3a123995 values ('business:'||business_a,jsonb_build_object('_ownerId',owner_a)),
    ('business:'||business_b,jsonb_build_object('_ownerId',owner_b));
  insert into business_worker_access values (business_a,owner_a,'shift','fixture','fixture',revision_a,true,now()),
    (business_b,owner_b,'shift','other fixture','other fixture',gen_random_uuid(),true,now());
  insert into business_worker_sessions(id,token_hash,business_id,owner_id,revision,username,display_name,expires_at)
    values(session_a,'fixture-token-hash',business_a,owner_a,revision_a,'shift','Test shift',now()+interval '1 hour');
  insert into business_worker_operations(session_id,operation_id) values(session_a,operation_a);
  insert into billing_catalog_items(id,business_id,owner_user_id,item_type,name,hsn_sac,unit,price_paise,gst_rate_bps,stock_quantity)
    values(item_id,business_a,owner_a,'product','Private fixture name','0','each',1000,0,8);
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  perform set_config('request.headers',jsonb_build_object(
    'x-perklyn-worker-session',session_a,'x-perklyn-worker-action','billing.catalog.edit','x-perklyn-worker-operation',operation_a
  )::text,true);

  update billing_catalog_items set stock_quantity=5 where id=item_id;
  select details into test_details from business_worker_activity where session_id=session_a and action='billing.catalog.edit';
  if test_details->>'stock_before' is distinct from '8.000' or test_details->>'stock_after' is distinct from '5.000' or test_details ? 'name'
    then raise exception 'Catalog audit snapshot missing or includes private fields: %',test_details; end if;
  rejected := false;
  begin
    insert into business_worker_operations(session_id,operation_id) values(session_a,operation_a);
  exception when unique_violation then rejected := true;
  end;
  if not rejected then raise exception 'Operation reservation was not idempotent'; end if;

  rejected := false;
  begin
    update billing_catalog_items set business_id=business_b, owner_user_id=owner_b where id=item_id;
  exception when raise_exception then rejected := true;
  end;
  if not rejected then raise exception 'Cross-business write succeeded'; end if;

  rejected := false;
  begin
    -- Fail the activity NOT NULL constraint after the catalog update begins.
    perform set_config('request.headers',jsonb_build_object(
      'x-perklyn-worker-session',session_a,'x-perklyn-worker-operation',operation_a
    )::text,true);
    update billing_catalog_items set stock_quantity=2 where id=item_id;
  exception when not_null_violation then rejected := true;
  end;
  select stock_quantity into stock_before from billing_catalog_items where id=item_id;
  if not rejected or stock_before<>5 then raise exception 'Catalog write survived an audit failure'; end if;

  perform set_config('request.headers',jsonb_build_object(
    'x-perklyn-worker-session',session_a,'x-perklyn-worker-action','customer.add','x-perklyn-worker-operation',operation_a
  )::text,true);
  if not (perklyn_worker_save_member(owner_a,business_a,'9001234567','{"id":10,"name":"Test","phone":"9001234567"}',
    jsonb_build_object('ownerId',owner_a,'phone','9001234567','customerName','Test','points',0),null,null)->>'created')::boolean
    then raise exception 'Worker customer was not created'; end if;
  if not exists(select 1 from business_worker_activity where session_id=session_a and action='customer.add' and details->>'record'='pending')
    then raise exception 'Customer creation did not produce an audit record'; end if;

  perform set_config('request.headers','{}',true);
  insert into billing_invoices(id,business_id,owner_user_id,invoice_number,fiscal_year,customer_name,customer_phone,
    place_of_supply_code,subtotal_paise,line_discount_paise,cart_discount_paise,taxable_paise,cgst_paise,sgst_paise,igst_paise,
    total_paise,points_per_rupee_snapshot,seller_snapshot,idempotency_key)
    values(invoice_id,business_a,owner_a,'INV-TEST-01','2026','Private buyer','9001234567','01',1000,0,0,1000,0,0,0,
      1000,1,'{"private":"Not for the audit"}',gen_random_uuid());
  perform set_config('request.headers',jsonb_build_object(
    'x-perklyn-worker-session',session_a,'x-perklyn-worker-action','invoice.delete','x-perklyn-worker-operation',operation_a
  )::text,true);
  perform perklyn_delete_billing_invoice(business_a,owner_a,invoice_id);
  select details into test_details from business_worker_activity where session_id=session_a and action='invoice.delete';
  if exists(select 1 from billing_invoices where id=invoice_id) or test_details->>'invoice' is distinct from 'INV-TEST-01'
    or test_details->>'total_minor' is distinct from '1000' or test_details ?| array['customer_name','customer_phone','seller_snapshot']
    then raise exception 'Invoice delete did not retain a safe audit snapshot'; end if;

  update business_worker_access set revision=gen_random_uuid() where business_id=business_a;
  rejected := false;
  begin
    update billing_catalog_items set stock_quantity=3 where id=item_id;
  exception when raise_exception then rejected := true;
  end;
  if not rejected then raise exception 'Rotated session still authorized writes'; end if;
  if (select count(*) from business_worker_activity where session_id=session_a)<>4
    then raise exception 'Failed or duplicate mutations created audit rows'; end if;
end $$;

rollback;
