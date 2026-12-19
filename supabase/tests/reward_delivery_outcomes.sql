-- Run against a local database after applying both reward delivery migrations.
begin;

create function pg_temp.reject_test_delivery_notification() returns trigger language plpgsql as $$
begin
  if new.key like 'notification:%' and new.value->>'body' like '%Fail notification%' then
    raise exception 'test_notification_failed';
  end if;
  return new;
end $$;
create trigger reject_test_delivery_notification before insert on public.kv_store_3a123995
  for each row execute function pg_temp.reject_test_delivery_notification();

do $$
declare
  customer uuid := 'f0000000-0000-4000-8000-000000000001';
  owner uuid := 'f0000000-0000-4000-8000-000000000002';
  other_owner uuid := 'f0000000-0000-4000-8000-000000000003';
  request_key uuid := 'f0000000-0000-4000-8000-000000000004';
  send_id uuid := 'f0000000-0000-4000-8000-000000000005';
  legacy_id uuid := 'f0000000-0000-4000-8000-000000000006';
  unsafe_id uuid := 'f0000000-0000-4000-8000-000000000007';
  rollback_id uuid := 'f0000000-0000-4000-8000-000000000008';
  refund_id uuid;
  b bigint := 900010002;
  phone text := '15559990002';
  member_key text := 'pending:15559990002:900010002';
  last_result jsonb;
  failure text;
begin
  insert into public.kv_store_3a123995(key,value) values
    ('business:' || b, jsonb_build_object('_ownerId',owner,'name','Test Bakery',
      'rewards','[{"id":1,"title":"Coffee","points":40,"deliveryEnabled":true}]'::jsonb)),
    ('login:customer:' || phone,jsonb_build_object('userId',customer)),
    (member_key,jsonb_build_object('ownerId',owner,'points',60,'customerName','Test member','phone',phone)),
    ('state:' || owner,jsonb_build_object('customers',jsonb_build_array(jsonb_build_object('phone',phone,'points',60)),
      'activities',jsonb_build_array(jsonb_build_object('id',legacy_id,'businessId',b,'phone',phone,'type','claimed','description','Reward delivery requested: Tea'))));

  refund_id := (public.perklyn_request_reward_delivery(customer,phone,b,1,40,request_key,'Test member','15559991111','Private street','Private note')->>'id')::uuid;
  if (select membership_key from public.reward_delivery_requests where id = refund_id) is distinct from member_key
    then raise exception 'Claim must store the original wallet, not the shipping phone'; end if;
  update public.kv_store_3a123995 set value = jsonb_set(value,'{rewards}','[]') where key = 'business:' || b;
  last_result := public.perklyn_resolve_reward_delivery(owner,b,refund_id,'refund');
  if last_result->>'status' is distinct from 'cancelled' or last_result->>'balance' is distinct from '60'
    or last_result->>'applied' is distinct from 'true' then raise exception 'Return original points even if the reward was removed'; end if;
  if last_result->'notice'->>'body' like '%Private%' or last_result->'notice'->>'body' like '%15559991111%'
    then raise exception 'Do not expose private fulfillment details in notifications'; end if;
  if (select value #>> '{customers,0,points}' from public.kv_store_3a123995 where key = 'state:' || owner) is distinct from '60'
    or (select value->>'delta' from public.kv_store_3a123995 where key = 'audit:' || b || ':delivery-refund:' || refund_id) is distinct from '40'
    then raise exception 'Refund must update owner balance and durable ledger'; end if;
  last_result := public.perklyn_resolve_reward_delivery(owner,b,refund_id,'refund');
  if last_result->>'applied' is distinct from 'false' or last_result->>'conflict' is distinct from 'false'
    then raise exception 'Retry must return prior outcome'; end if;
  if (public.perklyn_resolve_reward_delivery(owner,b,refund_id,'send')->>'conflict') is distinct from 'true'
    then raise exception 'Opposing actions must not change a refund'; end if;

  insert into public.reward_delivery_requests
    (id,request_key,customer_id,owner_id,business_id,reward_id,reward_title,points,recipient_name,phone,address,membership_key)
    values (send_id,send_id,customer,owner,b,1,'Coffee',10,'Test member','15559991111','Private street',null),
      (legacy_id,legacy_id,customer,owner,b,1,'Tea',7,'Test member','15559991111','Private street',null),
      (unsafe_id,unsafe_id,customer,owner,b,1,'Unknown legacy claim',5,'Test member',phone,'Private street',null),
      (rollback_id,rollback_id,customer,owner,b,1,'Fail notification',5,'Test member',phone,'Private street',member_key);

  last_result := public.perklyn_resolve_reward_delivery(owner,b,send_id,'send');
  if last_result->>'status' is distinct from 'sent' or last_result->>'balance' is not null
    or (select value->>'points' from public.kv_store_3a123995 where key = member_key) is distinct from '60'
    then raise exception 'Send must leave points alone'; end if;
  if (public.perklyn_resolve_reward_delivery(owner,b,send_id,'send')->>'applied') is distinct from 'false'
    or (public.perklyn_resolve_reward_delivery(owner,b,send_id,'refund')->>'conflict') is distinct from 'true'
    then raise exception 'Sent must be terminal and idempotent'; end if;

  if (public.perklyn_resolve_reward_delivery(owner,b,legacy_id,'refund')->>'balance') is distinct from '67'
    then raise exception 'Verified legacy wallet must be credited'; end if;
  begin perform public.perklyn_resolve_reward_delivery(owner,b,unsafe_id,'refund');
  exception when raise_exception then failure := sqlerrm; end;
  if failure is distinct from 'delivery_wallet_not_verified' then raise exception 'Unverifiable legacy wallet must not be credited'; end if;

  failure := null;
  begin perform public.perklyn_resolve_reward_delivery(other_owner,b,unsafe_id,'send');
  exception when raise_exception then failure := sqlerrm; end;
  if failure is distinct from 'delivery_not_found' then raise exception 'Unrelated owner must not resolve requests'; end if;
  failure := null;
  begin perform public.perklyn_resolve_reward_delivery(owner,b + 1,unsafe_id,'send');
  exception when raise_exception then failure := sqlerrm; end;
  if failure is distinct from 'delivery_not_found' then raise exception 'Wrong business must not resolve requests'; end if;

  failure := null;
  begin perform public.perklyn_resolve_reward_delivery(owner,b,rollback_id,'refund');
  exception when raise_exception then failure := sqlerrm; end;
  if failure is distinct from 'test_notification_failed'
    or (select status from public.reward_delivery_requests where id = rollback_id) is distinct from 'pending'
    or (select value->>'points' from public.kv_store_3a123995 where key = member_key) is distinct from '67'
    or (select count(*) from public.kv_store_3a123995 where key like 'notification:' || customer || ':%') <> 3
    then raise exception 'Notification failure must roll back the refund, and retries must not duplicate notifications'; end if;

  if public.perklyn_write_membership(member_key, jsonb_build_object('ownerId',owner,'points',20),
    jsonb_build_object('ownerId',owner,'points',60), false) then raise exception 'Stale balance write must not succeed'; end if;
  if not public.perklyn_write_membership(member_key, jsonb_build_object('ownerId',owner,'points',0,'phone',phone), null, true)
    or (select value->>'points' from public.kv_store_3a123995 where key = member_key) is distinct from '67'
    then raise exception 'Membership metadata writes must preserve balance'; end if;
  if has_function_privilege('authenticated','public.perklyn_resolve_reward_delivery(uuid,bigint,uuid,text)','execute')
    or has_function_privilege('service_role','public.perklyn_debit_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text)','execute')
    then raise exception 'The resolution and underlying debit were exposed incorrectly'; end if;
end $$;

rollback;
