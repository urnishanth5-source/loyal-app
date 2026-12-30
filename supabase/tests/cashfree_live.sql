begin;
do $$
declare
  b bigint := 90414001; forbidden bigint := 90414002;
  owner uuid := gen_random_uuid(); legacy_owner uuid := gen_random_uuid();
  tier uuid := gen_random_uuid(); monthly uuid := gen_random_uuid(); annual uuid := gen_random_uuid();
  a cashfree_live_checkouts; r cashfree_live_checkouts; signup cashfree_live_checkouts;
  request_id uuid := gen_random_uuid(); paid_end timestamptz; charged_at timestamptz := now();
  newer timestamptz := date_trunc('month',now()) - interval '10 days';
  older timestamptz := date_trunc('month',now()) - interval '1 month 10 days';
  user_id uuid := gen_random_uuid();
begin
  insert into subscription_tiers(id,name,slug,published,draft_monthly_paise,draft_annual_paise)
    values(tier,'Cashfree SQL fixture','cashfree-live-fixture',true,29900,269900);
  insert into subscription_tier_prices(id,tier_id,interval,amount_paise,currency,tax_inclusive)
    values(monthly,tier,'monthly',29900,'INR',true),(annual,tier,'annual',269900,'INR',true);
  insert into business_subscriptions(business_id,owner_user_id,signup_method,status,payment_required,dodo_subscription_id)
    values(b,owner,'admin_converted','pending',true,null),(forbidden,legacy_owner,'dodo','active',true,'fixture-legacy');
  insert into kv_store_3a123995(key,value) values
    ('business:' || b,jsonb_build_object('_ownerId',owner)),('business:' || forbidden,jsonb_build_object('_ownerId',legacy_owner));
  begin
    perform perklyn_reserve_cashfree_live(gen_random_uuid(),legacy_owner,b,monthly,'order',null,null);
    raise exception 'Accepted another owner';
  exception when raise_exception then if sqlerrm = 'Accepted another owner' then raise; end if; end;
  begin
    perform perklyn_reserve_cashfree_live(gen_random_uuid(),legacy_owner,forbidden,monthly,'order',null,null);
    raise exception 'Accepted an existing provider subscription';
  exception when raise_exception then if sqlerrm = 'Accepted an existing provider subscription' then raise; end if; end;
  begin
    perform perklyn_reserve_cashfree_live(gen_random_uuid(),owner,b,annual,'subscription',null,null);
    raise exception 'Accepted annual autorenew';
  exception when raise_exception then if sqlerrm = 'Accepted annual autorenew' then raise; end if; end;
  update subscription_tier_prices set tax_inclusive = false where id = annual;
  begin
    perform perklyn_reserve_cashfree_live(gen_random_uuid(),owner,b,annual,'order',null,null);
    raise exception 'Accepted tax-exclusive price';
  exception when raise_exception then if sqlerrm = 'Accepted tax-exclusive price' then raise; end if; end;
  update subscription_tier_prices set tax_inclusive = true where id = annual;
  a := perklyn_reserve_cashfree_live(request_id,owner,b,annual,'order',null,null);
  if a is distinct from perklyn_reserve_cashfree_live(request_id,owner,b,annual,'order',null,null) then
    raise exception 'Retry reserved a different checkout'; end if;
  begin
    perform perklyn_reserve_cashfree_live(gen_random_uuid(),owner,b,monthly,'order',null,null);
    raise exception 'Accepted a second open checkout';
  exception when unique_violation then null; end;
  begin
    perform perklyn_apply_cashfree_live(a.id,'fixture-order','order:fixture',269899,charged_at,null,false,false);
    raise exception 'Accepted an underpayment';
  exception when raise_exception then if sqlerrm = 'Accepted an underpayment' then raise; end if; end;
  perform perklyn_apply_cashfree_live(a.id,'fixture-order','order:fixture',269900,charged_at,null,false,false);
  perform perklyn_apply_cashfree_live(a.id,'fixture-order','order:fixture',269900,charged_at,null,false,false);
  perform perklyn_apply_cashfree_live(a.id,'fixture-order-replay','order:fixture',269900,charged_at,null,false,false);
  if (select count(*) from cashfree_live_payments where checkout_id = a.id) <> 1
    or not exists (select 1 from business_subscriptions where business_id = b and cashfree_billing = 'order'
      and not cashfree_renewing and current_period_end = ((charged_at at time zone 'Asia/Kolkata') + interval '1 year') at time zone 'Asia/Kolkata')
    then raise exception 'Prepaid period or event dedupe incorrect'; end if;
  update business_subscriptions set current_period_end = older - interval '1 day' where business_id = b;
  r := perklyn_reserve_cashfree_live(gen_random_uuid(),owner,b,monthly,'subscription',null,null);
  -- Set a fixture clock before the scheduled charge dates; nothing contacts a gateway.
  update cashfree_live_checkouts set created_at = older - interval '3 days' where id = a.id;
  update cashfree_live_checkouts set created_at = older - interval '2 days' where id = r.id;
  perform perklyn_apply_cashfree_live(r.id,'fixture-authorization',null,null,null,null,false,false);
  if (select current_period_end from business_subscriptions where business_id = b) > now() then
    raise exception 'Mandate authorization granted paid access'; end if;
  perform perklyn_apply_cashfree_live(r.id,'fixture-renewal','subscription:fixture-new',29900,newer,newer,false,false);
  select current_period_end into paid_end from business_subscriptions where business_id = b;
  perform perklyn_apply_cashfree_live(r.id,'fixture-initial-charge','subscription:fixture-old',29900,older,older,false,false);
  perform perklyn_apply_cashfree_live(r.id,'fixture-cancel',null,null,null,null,true,false);
  if not exists(select 1 from business_subscriptions where business_id = b
    and current_period_end = paid_end and not cashfree_renewing and cancel_at_period_end)
    then raise exception 'Late event or cancellation changed verified paid access'; end if;
  perform perklyn_apply_cashfree_live(r.id,'fixture-reviewed-refund',null,null,null,null,false,true);
  perform perklyn_apply_cashfree_live(r.id,'fixture-replayed-refunded-charge','subscription:fixture-new',29900,newer,newer,false,false);
  if not (select review_required from cashfree_live_checkouts where id = r.id) or
    (select current_period_end from business_subscriptions where business_id = b) is distinct from paid_end
    then raise exception 'Refund review or replay changed paid access'; end if;

  signup := perklyn_reserve_cashfree_live(gen_random_uuid(),null,null,monthly,'order',
    '{"phone":"919876543210","email":"cashfree-sql@example.invalid","name":"Fixture","businessName":"Fixture Business","device":"fixture"}',
    'fixture-hashed-token');
  insert into auth.users(id,email,raw_app_meta_data) values(user_id,'cashfree-sql@example.invalid',
    jsonb_build_object('perklyn_cashfree_signup',signup.id));
  begin
    perform perklyn_complete_cashfree_signup(signup.id,user_id,'signup-device:fixture');
    raise exception 'Signup without payment completed';
  exception when raise_exception then if sqlerrm = 'Signup without payment completed' then raise; end if; end;
  perform perklyn_apply_cashfree_live(signup.id,'fixture-signup','order:signup-fixture',29900,charged_at,null,false,false);
  perform perklyn_complete_cashfree_signup(signup.id,user_id,'signup-device:fixture');
  perform perklyn_complete_cashfree_signup(signup.id,user_id,'signup-device:fixture');
  if (select count(*) from business_subscriptions where owner_user_id = user_id and signup_method = 'cashfree') <> 1
    or not exists(select 1 from kv_store_3a123995 where key = 'login:business:919876543210' and value->>'userId' = user_id::text)
    then raise exception 'Signup did not finalize once'; end if;
  if has_table_privilege('anon','cashfree_live_payments','INSERT')
    or has_table_privilege('authenticated','cashfree_live_checkouts','SELECT')
    or has_function_privilege('authenticated','perklyn_apply_cashfree_live(uuid,text,text,bigint,timestamptz,timestamptz,boolean,boolean)','EXECUTE')
    then raise exception 'Browser role can access private payment state'; end if;
end $$;
rollback;
