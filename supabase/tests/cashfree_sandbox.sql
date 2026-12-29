begin;
do $$
declare
  b bigint := 90413001; live_id bigint := 90413002;
  owner_id uuid := gen_random_uuid(); live_owner uuid := gen_random_uuid();
  tier uuid := gen_random_uuid(); price uuid := gen_random_uuid(); annual uuid := gen_random_uuid();
  test_subscription uuid; live_subscription uuid;
  a public.cashfree_sandbox_checkouts; recurring public.cashfree_sandbox_checkouts;
  req uuid := gen_random_uuid(); charge_at timestamptz := clock_timestamp(); paid_end timestamptz;
begin
  insert into subscription_tiers(id,name,slug,published) values(tier,'SQL fixture','cashfree-test-fixture',true);
  insert into subscription_tier_prices(id,tier_id,interval,amount_paise,currency) values
    (price,tier,'monthly',29900,'INR'), (annual,tier,'annual',269900,'INR');
  insert into business_subscriptions(business_id,owner_user_id,signup_method,status)
    values(b,owner_id,'code','exempt') returning id into test_subscription;
  insert into business_subscriptions(business_id,owner_user_id,signup_method,status,payment_required,dodo_subscription_id)
    values(live_id,live_owner,'dodo','active',true,'cf-sql-live-dodo') returning id into live_subscription;
  insert into kv_store_3a123995(key,value) values
    ('business:' || b,jsonb_build_object('_ownerId',owner_id)),
    ('business:' || live_id,jsonb_build_object('_ownerId',live_owner));
  begin
    perform perklyn_allow_cashfree_sandbox_business(live_id);
    raise exception 'Enrolled a live Dodo customer';
  exception when raise_exception then
    if sqlerrm = 'Enrolled a live Dodo customer' then raise; end if;
  end;
  if perklyn_allow_cashfree_sandbox_business(b) <> test_subscription then raise exception 'Enrollment failed'; end if;
  if not exists (select 1 from business_subscriptions where id = test_subscription
    and payment_required and cashfree_sandbox and status = 'pending' and current_period_end is null)
    then raise exception 'Enrolled business received access before payment'; end if;
  begin
    insert into dodo_checkout_attempts(mode,target_key,business_subscription_id,tier_price_id,product_id)
    values('test','sandbox-isolation-check',test_subscription,price,'not-allowed');
    raise exception 'Dodo attempted to use a sandbox subscription';
  exception when raise_exception then
    if sqlerrm = 'Dodo attempted to use a sandbox subscription' then raise; end if;
  end;
  begin
    perform perklyn_reserve_cashfree_sandbox(b,live_owner,price,'order',gen_random_uuid());
    raise exception 'Reserved for another owner';
  exception when raise_exception then
    if sqlerrm = 'Reserved for another owner' then raise; end if;
  end;
  begin
    perform perklyn_reserve_cashfree_sandbox(b,owner_id,annual,'subscription',gen_random_uuid());
    raise exception 'Accepted annual recurring checkout';
  exception when raise_exception then
    if sqlerrm = 'Accepted annual recurring checkout' then raise; end if;
  end;
  a := perklyn_reserve_cashfree_sandbox(b,owner_id,annual,'order',req);
  if a.amount_paise <> 269900 or a <> perklyn_reserve_cashfree_sandbox(b,owner_id,annual,'order',req) then
    raise exception 'Checkout did not preserve pricing or retry identity'; end if;
  begin
    perform perklyn_apply_cashfree_sandbox(a.id,'event-1','order:sql-1',29900,charge_at,false);
    raise exception 'Applied an underpayment';
  exception when raise_exception then
    if sqlerrm = 'Applied an underpayment' then raise; end if;
  end;
  if perklyn_apply_cashfree_sandbox(a.id,'event-1','order:sql-1',269900,charge_at,false) <> 'paid'
    then raise exception 'Valid payment failed'; end if;
  select current_period_end into paid_end from business_subscriptions where id = test_subscription;
  if paid_end <= charge_at + interval '11 months'
    or perklyn_apply_cashfree_sandbox(a.id,'event-1','order:sql-1',269900,charge_at,false) <> 'duplicate'
    or perklyn_apply_cashfree_sandbox(a.id,'event-2','order:sql-1',269900,charge_at,false) <> 'paid'
    or (select count(*) from cashfree_sandbox_payments where checkout_id = a.id) <> 1
    or (select current_period_end from business_subscriptions where id=test_subscription) <> paid_end
    then raise exception 'Prepaid period or deduplication failed'; end if;
  update business_subscriptions set current_period_end = clock_timestamp() - interval '1 day' where id = test_subscription;
  recurring := perklyn_reserve_cashfree_sandbox(b,owner_id,price,'subscription',gen_random_uuid());
  perform perklyn_apply_cashfree_sandbox(recurring.id,null,'subscription:sql-1',29900,charge_at - interval '1 hour',false);
  perform perklyn_apply_cashfree_sandbox(recurring.id,null,'subscription:sql-2',29900,charge_at,false);
  select current_period_end into paid_end from business_subscriptions where id = test_subscription;
  if paid_end is distinct from (((charge_at at time zone 'Asia/Kolkata') + interval '1 month') at time zone 'Asia/Kolkata')
    then raise exception 'Recurring payments did not advance to the verified paid date'; end if;
  perform perklyn_apply_cashfree_sandbox(recurring.id,'event-close',null,null,null,true);
  if (select current_period_end from business_subscriptions where id=test_subscription) is distinct from paid_end
    or (select status from cashfree_sandbox_checkouts where id=recurring.id) <> 'closed'
    or not exists (select 1 from business_subscriptions where id=live_subscription and status='active'
      and dodo_subscription_id='cf-sql-live-dodo' and not cashfree_sandbox)
    then raise exception 'Mandate closure changed paid access or the live subscription'; end if;
end;
$$;
rollback;
