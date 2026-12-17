-- Run against a local database after applying the reward delivery migration.
begin;

do $$
declare
  customer uuid := 'e0000000-0000-4000-8000-000000000001';
  owner uuid := 'e0000000-0000-4000-8000-000000000002';
  request_key uuid := 'e0000000-0000-4000-8000-000000000003';
  other_key uuid := 'e0000000-0000-4000-8000-000000000004';
  first_receipt jsonb; retry_receipt jsonb;
  failure text;
  test_business bigint := 900010001;
  member_phone text := '15559990001';
  member_key text := 'pending:15559990001:900010001';
begin
  insert into public.kv_store_3a123995(key,value) values
    ('business:900010001', jsonb_build_object('_ownerId', owner, 'rewards',
      '[{"id":1,"title":"Coffee","points":40,"deliveryEnabled":true},{"id":2,"title":"Cake","points":20}]'::jsonb)),
    (member_key, jsonb_build_object('ownerId',owner,'points',60,'customerName','Test member')),
    ('state:' || owner, '{"customers":[{"phone":"+1 555 999 0001","points":60}],"activities":[]}');
  first_receipt := public.perklyn_request_reward_delivery(
    customer,member_phone,test_business,1,40,request_key,'Test member',member_phone,'1 Test Street','Side door');
  retry_receipt := public.perklyn_request_reward_delivery(
    customer,member_phone,test_business,1,40,request_key,'Test member',member_phone,'1 Test Street','Side door');
  if first_receipt is distinct from retry_receipt or first_receipt->>'balance' is distinct from '20' then
    raise exception 'Delivery should debit once and return the same receipt on retry';
  end if;

  begin
    perform public.perklyn_request_reward_delivery(
      customer,member_phone,test_business,1,40,other_key,'Test member',member_phone,'1 Test Street','');
  exception when raise_exception then failure := sqlerrm;
  end;
  if failure is distinct from 'delivery_insufficient_points' then raise exception 'Insufficient points must fail'; end if;

  failure := null;
  begin
    perform public.perklyn_request_reward_delivery(
      customer,member_phone,test_business,2,20,other_key,'Test member',member_phone,'1 Test Street','');
  exception when raise_exception then failure := sqlerrm;
  end;
  if failure is distinct from 'delivery_not_available' then raise exception 'Delivery must be enabled per reward'; end if;

  failure := null;
  begin
    perform public.perklyn_request_reward_delivery(
      customer,member_phone,test_business,1,5,other_key,'Test member',member_phone,'1 Test Street','');
  exception when raise_exception then failure := sqlerrm;
  end;
  if failure is distinct from 'delivery_points_changed' then raise exception 'A stale point cost must fail'; end if;

  if (select value->>'points' from public.kv_store_3a123995 where key = member_key) is distinct from '20'
    or (select count(*) from public.reward_delivery_requests where customer_id = customer and owner_id = owner and viewed_at is null) <> 1
    or (select value #>> '{customers,0,points}' from public.kv_store_3a123995 where key = 'state:' || owner) is distinct from '20'
    or (select jsonb_array_length(value->'activities') from public.kv_store_3a123995 where key = 'state:' || owner) is distinct from 1
    then raise exception 'Failed requests must leave balances, activity, and unread requests unchanged'; end if;

  if has_table_privilege('authenticated','public.reward_delivery_requests','select')
    or has_table_privilege('anon','public.reward_delivery_requests','select')
    or has_function_privilege('authenticated',
      'public.perklyn_request_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text)','execute')
    then raise exception 'Delivery details and debit function must not be directly accessible'; end if;
end $$;

rollback;
