alter table public.pending_business_signups alter column tier_price_id drop not null;
alter table public.dodo_checkout_attempts
  alter column tier_price_id drop not null,
  add column free_signup boolean not null default false,
  add constraint dodo_free_signup_shape check (
    (free_signup and signup_id is not null and tier_price_id is null and provider_subscription_id is null)
    or (not free_signup and tier_price_id is not null)
  );

create function public.perklyn_confirm_dodo_free_signup(p_mode text, p_event text, p_attempt uuid, p_payment text)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare a dodo_checkout_attempts;
begin
  select * into strict a from dodo_checkout_attempts where id = p_attempt and mode = p_mode for update;
  if not a.free_signup or a.session_id is null or p_payment is null or p_payment = ''
    or a.status not in ('pending','paid','consumed')
    or (a.payment_id is not null and a.payment_id <> p_payment)
    then raise exception 'Free payment does not match checkout'; end if;
  if a.status = 'pending' then
    update dodo_checkout_attempts set status = 'paid', payment_id = p_payment, checked_at = now() where id = p_attempt;
    update pending_business_signups set paid_at = now(), updated_at = now() where id = a.signup_id;
  end if;
  if p_event is not null then
    update dodo_webhook_inbox set status = 'processed', processed_at = now() where mode = p_mode and event_id = p_event;
  end if;
  return case when a.status = 'consumed' then 'consumed' else 'paid' end;
end $$;

revoke all on function public.perklyn_confirm_dodo_free_signup(text,text,uuid,text) from public, anon, authenticated;
grant execute on function public.perklyn_confirm_dodo_free_signup(text,text,uuid,text) to service_role;

create or replace function public.perklyn_complete_dodo_signup(
  p_signup uuid, p_user uuid, p_device_key text, p_customer text,
  p_start timestamptz, p_end timestamptz
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare s pending_business_signups; a dodo_checkout_attempts; p subscription_tier_prices;
  profile jsonb; phone_key text; device_accounts jsonb; now_at timestamptz := now();
begin
  select * into strict a from dodo_checkout_attempts where signup_id = p_signup for update;
  select * into strict s from pending_business_signups where id = p_signup for update;
  if s.consumed_user_id is not null then
    if s.consumed_user_id <> p_user then raise exception 'Signup already completed'; end if;
    return (select value from kv_store_3a123995 where key = 'profile:' || p_user::text);
  end if;
  if a.status <> 'paid' or a.payment_id is null or p_user is distinct from perklyn_dodo_signup_identity(p_signup)
    or a.tier_price_id is distinct from s.tier_price_id
    or (not a.free_signup and (a.provider_subscription_id is null or p_end is null or p_end <= now_at))
    then raise exception 'A verified payment is required'; end if;
  phone_key := 'login:business:' || s.phone;
  perform pg_advisory_xact_lock(hashtextextended(p_device_key, 0));
  if exists(select 1 from kv_store_3a123995 where key = phone_key) then raise exception 'Business phone is already registered'; end if;
  select coalesce(value->'accountIds', '[]'::jsonb) into device_accounts from kv_store_3a123995 where key = p_device_key;
  device_accounts := coalesce(device_accounts, '[]'::jsonb);
  if jsonb_array_length(device_accounts) >= 5 then raise exception 'Device account limit reached'; end if;
  device_accounts := device_accounts || to_jsonb(p_user);
  profile := jsonb_build_object('id', p_user, 'role', 'business', 'name', s.owner_name, 'phone', s.phone,
    'email', s.email, 'businessName', s.business_name, 'signupMethod', 'dodo', 'createdAt', now_at);
  if a.free_signup then
    profile := profile || jsonb_build_object('dodoFreeSignup', true);
    insert into business_subscriptions(owner_user_id, signup_method, payment_required, dodo_mode, status)
      values(p_user,'dodo',false,a.mode,'exempt');
  else
    select * into strict p from subscription_tier_prices where id = a.tier_price_id;
    insert into business_subscriptions(owner_user_id, signup_method, payment_required, tier_id, tier_price_id, interval,
      dodo_subscription_id, dodo_customer_id, dodo_mode, status, current_period_start, current_period_end)
      values(p_user,'dodo',true,p.tier_id,p.id,p.interval,a.provider_subscription_id,p_customer,a.mode,'active',p_start,p_end);
  end if;
  insert into kv_store_3a123995(key,value) values
    ('profile:' || p_user::text, profile), (phone_key, jsonb_build_object('email',s.email,'userId',p_user));
  insert into kv_store_3a123995(key,value) values
    (p_device_key,jsonb_build_object('accountIds',device_accounts,'count',jsonb_array_length(device_accounts),'updatedAt',now_at))
    on conflict (key) do update set value = excluded.value;
  update pending_business_signups set consumed_user_id = p_user, consumed_at = now_at, updated_at = now_at where id = p_signup;
  update dodo_checkout_attempts set status = 'consumed' where id = a.id;
  return profile;
end $$;
