alter table public.cashfree_checkout_attempts add column environment text not null default 'sandbox' check(environment in ('sandbox','production'));
create function public.perklyn_reserve_cashfree_v2(p_environment text,p_id uuid,p_business bigint,p_owner uuid,p_signup uuid,p_price uuid)
returns public.cashfree_checkout_attempts language plpgsql security definer set search_path=public,pg_temp as $$
declare s business_subscriptions; p subscription_tier_prices; a cashfree_checkout_attempts; pending pending_business_signups;
begin
  if p_signup is not null then
    select * into strict pending from pending_business_signups where id=p_signup for update;
    if pending.tier_price_id <> p_price or pending.consumed_user_id is not null then raise exception 'Invalid signup'; end if;
    perform pg_advisory_xact_lock(hashtextextended('cashfree-signup:'||pending.phone,0));
    if exists(select 1 from kv_store_3a123995 where key='login:business:'||pending.phone)
      or exists(select 1 from cashfree_checkout_attempts other join pending_business_signups target on target.id=other.signup_id
        where target.phone=pending.phone and target.id<>p_signup and other.status<>'closed')
      then raise exception 'An account or checkout already exists for this phone. Resume it or contact support'; end if;
    select * into a from cashfree_checkout_attempts where signup_id=p_signup;
  else
    select * into strict s from business_subscriptions where business_id=p_business and owner_user_id=p_owner for update;
    if not s.payment_required or s.cashfree_sandbox or s.access_override='force_restricted'
      or s.dodo_subscription_id is not null or s.razorpay_subscription_id is not null
      or coalesce(s.current_period_end>now(),false)
      or exists(select 1 from kv_store_3a123995 where key='business-status:'||p_business and value->'paused'='true'::jsonb)
      then raise exception 'This business cannot start another subscription'; end if;
    select * into a from cashfree_checkout_attempts where business_subscription_id=s.id
      and (status in ('pending','paid') or (kind='subscription' and status='consumed'));
  end if;
  if a.id is not null then
    if a.environment <> p_environment then raise exception 'Previous checkout environment mismatch'; end if;
    if a.tier_price_id <> p_price then raise exception 'Resume the existing checkout before changing plans'; end if;
    return a;
  end if;
  select prices.* into strict p from subscription_tier_prices prices join subscription_tiers t on t.id=prices.tier_id
    where prices.id=p_price and prices.retired_at is null and prices.published_at<=now()
      and prices.currency='INR' and t.published and t.archived_at is null
      and prices.amount_paise=case prices.interval when 'monthly' then t.draft_monthly_paise else t.draft_annual_paise end;
  insert into cashfree_checkout_attempts(environment,id,signup_id,business_subscription_id,tier_price_id,kind,merchant_id,amount_paise,interval)
    values(p_environment,p_id,p_signup,s.id,p.id,case p.interval when 'monthly' then 'subscription' else 'order' end,
      (case when p_environment='production' then 'pkpr_' else 'pkcf_' end)||replace(p_id::text,'-',''),p.amount_paise,p.interval) returning * into a;
  return a;
end $$;

revoke all on function public.perklyn_reserve_cashfree_v2(text,uuid,bigint,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.perklyn_reserve_cashfree_v2(text,uuid,bigint,uuid,uuid,uuid) to service_role;

;
