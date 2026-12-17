create table public.reward_delivery_requests (
  id uuid primary key default gen_random_uuid(),
  request_key uuid not null,
  customer_id uuid not null,
  owner_id uuid not null,
  business_id bigint not null,
  reward_id bigint not null,
  reward_title text not null,
  points integer not null check (points > 0),
  recipient_name text not null check (char_length(recipient_name) between 1 and 120),
  phone text not null check (char_length(phone) between 7 and 32),
  address text not null check (char_length(address) between 1 and 500),
  notes text not null default '' check (char_length(notes) <= 500),
  created_at timestamptz not null default now(),
  viewed_at timestamptz,
  unique (customer_id, request_key)
);

create index reward_delivery_owner_inbox on public.reward_delivery_requests (owner_id, business_id, created_at desc, id desc);
create index reward_delivery_owner_unread on public.reward_delivery_requests (owner_id, business_id) where viewed_at is null;
create index reward_delivery_customer_history on public.reward_delivery_requests (customer_id, business_id, created_at desc);
alter table public.reward_delivery_requests enable row level security;
revoke all on public.reward_delivery_requests from public, anon, authenticated;
grant select, update on public.reward_delivery_requests to service_role;

create function public.perklyn_request_reward_delivery(
  p_customer uuid, p_member_phone text, p_business bigint, p_reward bigint, p_expected_points integer, p_request uuid,
  p_name text, p_phone text, p_address text, p_notes text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  existing reward_delivery_requests;
  request_row reward_delivery_requests;
  business jsonb; membership jsonb; reward jsonb; owner_state jsonb;
  member_key text := 'pending:' || p_member_phone || ':' || p_business;
  owner_key text; owner uuid; cost integer; balance integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_customer::text || ':' || p_request::text, 0));
  select * into existing from reward_delivery_requests where customer_id = p_customer and request_key = p_request;
  if found then
    if existing.business_id <> p_business or existing.reward_id <> p_reward then
      raise exception 'delivery_request_mismatch';
    end if;
    select (value->>'points')::integer into balance from kv_store_3a123995 where key = member_key;
    return jsonb_build_object('id',existing.id,'balance',balance,'title',existing.reward_title,
      'points',existing.points,'createdAt',existing.created_at);
  end if;

  select value into business from kv_store_3a123995 where key = 'business:' || p_business for share;
  select r into reward from jsonb_array_elements(coalesce(business->'rewards','[]'::jsonb)) r
    where r->>'id' = p_reward::text limit 1;
  if business->>'_ownerId' is null or reward->'deliveryEnabled' is distinct from 'true'::jsonb then
    raise exception 'delivery_not_available';
  end if;
  owner := (business->>'_ownerId')::uuid;
  owner_key := 'state:' || owner;
  cost := (reward->>'points')::integer;
  if cost is distinct from p_expected_points then raise exception 'delivery_points_changed'; end if;
  select value into membership from kv_store_3a123995 where key = member_key for update;
  if membership->>'ownerId' is distinct from owner::text then raise exception 'delivery_not_a_member'; end if;
  balance := (membership->>'points')::integer;
  if cost is null or cost <= 0 or balance is null or balance < cost then raise exception 'delivery_insufficient_points'; end if;
  balance := balance - cost;
  insert into reward_delivery_requests(request_key,customer_id,owner_id,business_id,reward_id,reward_title,
    points,recipient_name,phone,address,notes)
    values(p_request,p_customer,owner,p_business,p_reward,reward->>'title',cost,p_name,p_phone,p_address,p_notes)
    returning * into request_row;
  update kv_store_3a123995 set value = membership || jsonb_build_object('points',balance,'updatedAt',now()) where key = member_key;

  select value into owner_state from kv_store_3a123995 where key = owner_key for update;
  if found then
    update kv_store_3a123995 set value = owner_state || jsonb_build_object(
      'customers', coalesce((select jsonb_agg(
        case when regexp_replace(coalesce(item->>'phone',''),'\D','','g') = p_member_phone
          then item || jsonb_build_object('points',balance) else item end order by ord)
        from jsonb_array_elements(coalesce(owner_state->'customers','[]'::jsonb)) with ordinality as c(item,ord)), '[]'::jsonb),
      'activities', jsonb_build_array(jsonb_build_object('id',request_row.id,'businessId',p_business,
        'customerName',coalesce(membership->>'customerName','Customer'),'phone',p_member_phone,
        'type','claimed','points',cost,'description','Reward delivery requested: ' || request_row.reward_title,
        'occurredAt',request_row.created_at)) || coalesce(owner_state->'activities','[]'::jsonb)
    ) where key = owner_key;
  end if;
  return jsonb_build_object('id',request_row.id,'balance',balance,'title',request_row.reward_title,
    'points',cost,'createdAt',request_row.created_at);
end $$;

revoke all on function public.perklyn_request_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text) from public, anon, authenticated;
grant execute on function public.perklyn_request_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text) to service_role;
