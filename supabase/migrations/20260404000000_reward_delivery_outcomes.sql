alter table public.reward_delivery_requests
  add column status text not null default 'pending' check (status in ('pending','sent','cancelled')),
  add column resolved_at timestamptz,
  add column resolved_by uuid,
  add column membership_key text,
  add column refunded_balance integer,
  add constraint reward_delivery_resolution_shape check (
    (status = 'pending' and resolved_at is null and resolved_by is null and refunded_balance is null)
    or (status = 'sent' and resolved_at is not null and resolved_by is not null and refunded_balance is null)
    or (status = 'cancelled' and resolved_at is not null and resolved_by is not null and refunded_balance >= 0 and refunded_balance is not null)
  );

alter function public.perklyn_request_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text)
  rename to perklyn_debit_reward_delivery;
revoke all on function public.perklyn_debit_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text) from public, anon, authenticated, service_role;

create function public.perklyn_request_reward_delivery(
  p_customer uuid, p_member_phone text, p_business bigint, p_reward bigint, p_expected_points integer,
  p_request uuid, p_name text, p_phone text, p_address text, p_notes text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare receipt jsonb; was_existing boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_customer::text || ':' || p_request::text, 0));
  select exists(select 1 from reward_delivery_requests where customer_id = p_customer and request_key = p_request) into was_existing;
  receipt := perklyn_debit_reward_delivery(p_customer,p_member_phone,p_business,p_reward,p_expected_points,p_request,p_name,p_phone,p_address,p_notes);
  if not was_existing then
    update reward_delivery_requests set membership_key = 'pending:' || p_member_phone || ':' || p_business
      where customer_id = p_customer and request_key = p_request;
  end if;
  return receipt;
end $$;

create function public.perklyn_resolve_reward_delivery(p_owner uuid, p_business bigint, p_id uuid, p_action text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  req reward_delivery_requests;
  business jsonb; owner_state jsonb; membership jsonb; login jsonb;
  expected_status text; member_key text; member_phone text; owner_key text := 'state:' || p_owner;
  balance integer; credit jsonb; notice jsonb; notice_key text; business_name text;
  resolved_at_time timestamptz;
begin
  if p_action is null or p_action not in ('refund','send') then raise exception 'delivery_invalid_action'; end if;
  expected_status := case when p_action = 'refund' then 'cancelled' else 'sent' end;
  select value into business from kv_store_3a123995 where key = 'business:' || p_business for share;
  if business->>'_ownerId' is distinct from p_owner::text then raise exception 'delivery_not_found'; end if;
  select * into req from reward_delivery_requests
    where id = p_id and business_id = p_business and owner_id = p_owner for update;
  if not found then raise exception 'delivery_not_found'; end if;
  if req.status <> 'pending' then
    return jsonb_build_object('id',req.id,'status',req.status,'resolved_at',req.resolved_at,
      'balance',req.refunded_balance,'applied',false,'conflict',req.status <> expected_status);
  end if;

  resolved_at_time := clock_timestamp();
  if p_action = 'refund' then
    member_key := req.membership_key;
    if member_key is null then
      select regexp_replace(coalesce(activity->>'phone',''), '[^0-9]', '', 'g') into member_phone
        from kv_store_3a123995 s cross join lateral jsonb_array_elements(coalesce(s.value->'activities','[]'::jsonb)) activity
        where s.key = owner_key and activity->>'id' = req.id::text and activity->>'businessId' = p_business::text
          and activity->>'type' = 'claimed' and activity->>'description' = 'Reward delivery requested: ' || req.reward_title
        limit 1;
      member_key := 'pending:' || nullif(member_phone,'') || ':' || p_business;
    end if;
    member_phone := split_part(member_key, ':', 2);
    if member_phone is null or member_phone !~ '^[0-9]{7,15}$'
      or member_key is distinct from ('pending:' || member_phone || ':' || p_business) then
      raise exception 'delivery_wallet_not_verified';
    end if;
    select value into login from kv_store_3a123995 where key = 'login:customer:' || member_phone for share;
    if login->>'userId' is distinct from req.customer_id::text then raise exception 'delivery_wallet_not_verified'; end if;
    select value into membership from kv_store_3a123995 where key = member_key for update;
    if membership->>'ownerId' is distinct from p_owner::text
      or coalesce(membership->>'points','') !~ '^[0-9]{1,10}$' then raise exception 'delivery_wallet_not_verified'; end if;
    if (membership->>'points')::bigint + req.points > 2147483647 then raise exception 'delivery_wallet_not_verified'; end if;
    balance := (membership->>'points')::integer + req.points;
    update kv_store_3a123995 set value = membership || jsonb_build_object('points',balance,'updatedAt',resolved_at_time) where key = member_key;
    credit := jsonb_build_object('id','delivery-refund:' || req.id,'businessId',p_business,'phone',member_phone,
      'customerName',coalesce(membership->>'customerName','Customer'),'type','adjusted','points',req.points,'delta',req.points,
      'description','Reward delivery cancelled: ' || req.reward_title,'occurredAt',resolved_at_time);
    insert into kv_store_3a123995(key,value) values ('audit:' || p_business || ':delivery-refund:' || req.id,credit);
    select value into owner_state from kv_store_3a123995 where key = owner_key for update;
    if found then
      update kv_store_3a123995 set value = owner_state || jsonb_build_object(
        'customers', coalesce((select jsonb_agg(case when regexp_replace(coalesce(item->>'phone',''),'[^0-9]','','g') = member_phone
            then item || jsonb_build_object('points',balance) else item end order by ord)
          from jsonb_array_elements(coalesce(owner_state->'customers','[]'::jsonb)) with ordinality c(item,ord)), '[]'::jsonb),
        'activities', jsonb_build_array(credit) || coalesce(owner_state->'activities','[]'::jsonb)
      ) where key = owner_key;
    end if;
  end if;

  update reward_delivery_requests set status = expected_status, resolved_at = resolved_at_time, resolved_by = p_owner,
    refunded_balance = balance, membership_key = coalesce(member_key,req.membership_key) where id = req.id;
  business_name := coalesce(nullif(business->>'name',''),'The business');
  notice_key := 'notification:' || req.customer_id || ':' || floor(extract(epoch from resolved_at_time) * 1000)::bigint || ':' || req.id;
  notice := jsonb_build_object('id',req.id,'userId',req.customer_id,'_key',notice_key,'createdAt',resolved_at_time,'readAt',null,
    'type',case when p_action = 'refund' then 'reward_delivery_refunded' else 'reward_delivery_sent' end,
    'category','loyaltyActivity','businessId',p_business,'businessName',business_name,
    'title',case when p_action = 'refund' then 'Reward cancelled — points returned' else 'Reward sent' end,
    'body',case when p_action = 'refund' then business_name || ' cancelled ' || req.reward_title || ' and returned ' || req.points || ' points.'
      else business_name || ' sent your reward: ' || req.reward_title || '.' end);
  insert into kv_store_3a123995(key,value) values (notice_key,notice);
  return jsonb_build_object('id',req.id,'status',expected_status,'resolved_at',resolved_at_time,'balance',balance,
    'applied',true,'conflict',false,'notice',notice);
end $$;

-- Existing membership metadata writes must never replace a balance read before a refund.
create function public.perklyn_write_membership(p_key text, p_value jsonb, p_expected jsonb, p_keep_balance boolean)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare changed integer;
begin
  if p_keep_balance then
    insert into kv_store_3a123995 as k(key,value) values (p_key,p_value)
      on conflict(key) do update set value = excluded.value || jsonb_build_object('points',k.value->'points')
      where k.value->>'ownerId' = excluded.value->>'ownerId';
  elsif p_expected is null then
    insert into kv_store_3a123995(key,value) values (p_key,p_value) on conflict(key) do nothing;
  else
    update kv_store_3a123995 set value = p_value where key = p_key and value = p_expected;
  end if;
  get diagnostics changed = row_count;
  return changed = 1;
end $$;

revoke all on function public.perklyn_request_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text),
  public.perklyn_resolve_reward_delivery(uuid,bigint,uuid,text), public.perklyn_write_membership(text,jsonb,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.perklyn_request_reward_delivery(uuid,text,bigint,bigint,integer,uuid,text,text,text,text),
  public.perklyn_resolve_reward_delivery(uuid,bigint,uuid,text), public.perklyn_write_membership(text,jsonb,jsonb,boolean) to service_role;
