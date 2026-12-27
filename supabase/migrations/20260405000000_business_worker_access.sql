create table public.business_worker_access (
  business_id bigint primary key,
  owner_id uuid not null,
  username text not null,
  salt text not null,
  password_hash text not null,
  revision uuid not null default gen_random_uuid(),
  enabled boolean not null default true,
  updated_at timestamptz not null default now()
);
create table public.business_worker_sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  business_id bigint not null references public.business_worker_access(business_id),
  owner_id uuid not null,
  revision uuid not null,
  username text not null,
  display_name text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create table public.business_worker_activity (
  id bigint generated always as identity primary key,
  business_id bigint not null,
  owner_id uuid not null,
  session_id uuid not null references public.business_worker_sessions(id),
  username text not null,
  display_name text not null,
  action text not null,
  outcome text not null check (outcome in ('completed','requested','denied')),
  details jsonb not null default '{}',
  created_at timestamptz not null default clock_timestamp()
);
create index business_worker_history on public.business_worker_activity(owner_id,business_id,created_at desc,id desc);
create table public.business_worker_operations (
  session_id uuid not null references public.business_worker_sessions(id),
  operation_id uuid not null,
  created_at timestamptz not null default now(),
  primary key(session_id, operation_id)
);
alter table public.business_worker_access enable row level security;
alter table public.business_worker_sessions enable row level security;
alter table public.business_worker_activity enable row level security;
alter table public.business_worker_operations enable row level security;
revoke all on public.business_worker_access,public.business_worker_sessions,public.business_worker_activity,public.business_worker_operations from public,anon,authenticated,service_role;
grant select,insert,update on public.business_worker_access,public.business_worker_sessions to service_role;
grant select,insert on public.business_worker_activity to service_role;
grant insert,delete,select on public.business_worker_operations to service_role;
grant usage on sequence public.business_worker_activity_id_seq to service_role;

create table public.business_worker_login_limits (
  bucket text primary key,
  hits integer not null,
  resets_at timestamptz not null
);
alter table public.business_worker_login_limits enable row level security;
revoke all on public.business_worker_login_limits from public,anon,authenticated,service_role;
create function public.perklyn_worker_login_limit(p_ip text, p_business_login text) returns boolean
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  ts timestamptz := clock_timestamp();
  ip_hits int;
  login_hits int;
begin
  -- Always lock the IP bucket first. Reject before creating more buckets if the IP is already limited.
  insert into business_worker_login_limits as t values ('ip:'||p_ip,1,ts+interval '15 minutes')
  on conflict(bucket) do update set
    hits=case when t.resets_at<=ts then 1 else least(t.hits+1,26) end,
    resets_at=case when t.resets_at<=ts then excluded.resets_at else t.resets_at end
  returning hits into ip_hits;
  if ip_hits>25 then return false; end if;
  insert into business_worker_login_limits as t values ('login:'||p_business_login,1,ts+interval '15 minutes')
  on conflict(bucket) do update set
    hits=case when t.resets_at<=ts then 1 else least(t.hits+1,11) end,
    resets_at=case when t.resets_at<=ts then excluded.resets_at else t.resets_at end
  returning hits into login_hits;
  if random()<0.01 then delete from business_worker_login_limits where resets_at < ts - interval '1 day'; end if;
  return login_hits<=10;
end $$;
revoke all on function public.perklyn_worker_login_limit(text,text) from public,anon,authenticated;
grant execute on function public.perklyn_worker_login_limit(text,text) to service_role;

create function public.perklyn_worker_audit_write() returns trigger language plpgsql
security definer set search_path=public,pg_temp as $$
declare
  headers jsonb := coalesce(nullif(current_setting('request.headers',true),''),'{}')::jsonb;
  claims jsonb := coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb;
  actor business_worker_sessions;
  entry jsonb; before_entry jsonb; after_entry jsonb; data jsonb;
  row_business text; row_owner text; resource text; action text; detail jsonb;
begin
  if not (headers ? 'x-perklyn-worker-session') then return null; end if;
  if claims->>'role' is distinct from 'service_role' then raise exception 'Worker database context is not trusted'; end if;
  before_entry := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  after_entry := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  entry := coalesce(after_entry,before_entry);
  action := headers->>'x-perklyn-worker-action';
  resource := tg_table_name;
  if tg_table_name = 'kv_store_3a123995' then
    resource := split_part(entry->>'key',':',1);
    data := entry->'value';
    if resource not in ('pending','nfc-issue','rfid-transaction','rfid-card') then return null; end if;
    if resource='nfc-issue' and action='nfc.issue' and tg_op='UPDATE' then return null; end if;
    row_business := case when resource = 'pending' then split_part(entry->>'key',':',3)
      when resource in ('rfid-transaction','rfid-card') then split_part(entry->>'key',':',2) else data->>'businessId' end;
    row_owner := data->>'ownerId';
    detail := jsonb_strip_nulls(jsonb_build_object('reference',data->>'id','status',data->>'status','card',data->>'cardId',
      'point_change',case when resource='pending' then
        coalesce((after_entry->'value'->>'points')::numeric,0)-coalesce((before_entry->'value'->>'points')::numeric,0)
        else coalesce(data->>'delta',data->>'amount',data->>'points')::numeric end));
  else
    row_business := entry->>'business_id';
    row_owner := coalesce(entry->>'owner_user_id',entry->>'owner_id');
    if resource='reward_delivery_requests' and before_entry->>'status' is not distinct from after_entry->>'status'
      and before_entry->>'viewed_at' is not distinct from after_entry->>'viewed_at' then return null; end if;
    detail := jsonb_strip_nulls(jsonb_build_object('reference',entry->>'id','invoice',entry->>'invoice_number',
      'document',entry->>'credit_note_number','status',entry->>'status','total_minor',entry->'total_paise',
      'points',coalesce(entry->'points',entry->'points_awarded',entry->'points_reversed'),
      'stock_before',before_entry->'stock_quantity','stock_after',after_entry->'stock_quantity',
      'prior_total_minor',case when resource='billing_invoices' and tg_op='UPDATE' then before_entry->'total_paise' end));
  end if;
  select s.* into actor from business_worker_sessions s join business_worker_access a on a.business_id=s.business_id
    where s.id=(headers->>'x-perklyn-worker-session')::uuid and a.enabled and s.revision=a.revision
      and s.owner_id=a.owner_id and s.revoked_at is null and s.expires_at>clock_timestamp()
    for share of s,a;
  if not found or actor.business_id::text is distinct from row_business
    or (row_owner is not null and row_owner<>actor.owner_id::text)
    or not exists(select 1 from kv_store_3a123995 where key='business:' || actor.business_id and value->>'_ownerId'=actor.owner_id::text)
    or exists(select 1 from kv_store_3a123995 where key='business-status:' || actor.business_id and value->'paused'='true'::jsonb)
    then raise exception 'Worker session does not authorize this change'; end if;
  if not exists(select 1 from business_worker_operations o where o.session_id=actor.id and o.operation_id=(headers->>'x-perklyn-worker-operation')::uuid)
    then raise exception 'Worker operation is not reserved'; end if;
  if resource='nfc-issue' and action='nfc.cancel' and before_entry->'value'->>'workerSessionId' is distinct from actor.id::text
    then raise exception 'Worker did not create this NFC issue'; end if;
  insert into business_worker_activity(business_id,owner_id,session_id,username,display_name,action,outcome,details)
    values(actor.business_id,actor.owner_id,actor.id,actor.username,actor.display_name,action,'completed',
      detail || jsonb_build_object('record',resource,'change',lower(tg_op),'operation',headers->>'x-perklyn-worker-operation'));
  return null;
end $$;
revoke all on function public.perklyn_worker_audit_write() from public,anon,authenticated,service_role;

create function public.perklyn_worker_session_event() returns trigger language plpgsql
security definer set search_path=public,pg_temp as $$
begin
  if tg_op='UPDATE' and (old.revoked_at is not null or new.revoked_at is null) then return null; end if;
  insert into business_worker_activity(business_id,owner_id,session_id,username,display_name,action,outcome)
    values(new.business_id,new.owner_id,new.id,new.username,new.display_name,
      case when tg_op='INSERT' then 'session.sign_in' else 'session.sign_out' end,'completed');
  return null;
end $$;
revoke all on function public.perklyn_worker_session_event() from public,anon,authenticated,service_role;
create trigger perklyn_worker_session_event after insert or update of revoked_at on public.business_worker_sessions
  for each row execute function public.perklyn_worker_session_event();

-- Keep the wallet, existing owner/customer activity projections and the worker audit in one transaction.
create function public.perklyn_worker_save_member(
  p_owner uuid, p_business bigint, p_phone text, p_customer jsonb, p_membership jsonb,
  p_expected jsonb, p_activity jsonb
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  member_key text := 'pending:'||p_phone||':'||p_business;
  state_key text := 'state:'||p_owner;
  member jsonb;
  current_state jsonb;
  customer jsonb;
  customer_rows jsonb;
  created boolean := false;
  headers jsonb := coalesce(nullif(current_setting('request.headers',true),''),'{}')::jsonb;
begin
  if not (headers ? 'x-perklyn-worker-session') or p_phone !~ '^[0-9]{7,15}$' then
    raise exception 'Invalid worker membership operation';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(member_key, 0));
  select value into member from kv_store_3a123995 where key=member_key for update;
  if member is not null and member->>'ownerId' is distinct from p_owner::text then
    return jsonb_build_object('ok',false);
  end if;
  if p_activity is not null then
    if member is null or member is distinct from p_expected or
      coalesce((p_membership->>'points')::bigint,0) <= coalesce((member->>'points')::bigint,0) then
      return jsonb_build_object('ok',false);
    end if;
    update kv_store_3a123995 set value=p_membership where key=member_key;
    member := p_membership;
    insert into kv_store_3a123995(key,value) values ('audit:'||p_business||':'||floor(extract(epoch from clock_timestamp())*1000)||':'||(p_activity->>'id'),p_activity);
  elsif member is null then
    insert into kv_store_3a123995(key,value) values (member_key,p_membership) on conflict do nothing;
    if not found then return jsonb_build_object('ok',false); end if;
    member := p_membership;
    created := true;
  else
    return jsonb_build_object('ok',true,'customer',p_customer||jsonb_build_object('name',member->>'customerName','phone',member->>'phone','points',member->'points'),'created',false);
  end if;
  insert into kv_store_3a123995(key,value) values (state_key,'{}') on conflict do nothing;
  select value into current_state from kv_store_3a123995 where key=state_key for update;
  select c into customer from jsonb_array_elements(coalesce(current_state->'customers','[]')) c
    where regexp_replace(c->>'phone','\D','','g')=p_phone limit 1;
  customer := coalesce(customer,p_customer) || jsonb_build_object('points',member->'points');
  select coalesce(jsonb_agg(c),'[]') into customer_rows
    from jsonb_array_elements(coalesce(current_state->'customers','[]')) c
    where regexp_replace(c->>'phone','\D','','g') is distinct from p_phone;
  current_state := jsonb_set(current_state,'{customers}',jsonb_build_array(customer)||customer_rows);
  if p_activity is not null then
    current_state := jsonb_set(current_state,'{activities}',jsonb_build_array(p_activity)||coalesce(current_state->'activities','[]'));
  end if;
  update kv_store_3a123995 set value=current_state where key=state_key;
  return jsonb_build_object('ok',true,'customer',customer,'created',created);
end $$;
revoke all on function public.perklyn_worker_save_member(uuid,bigint,text,jsonb,jsonb,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.perklyn_worker_save_member(uuid,bigint,text,jsonb,jsonb,jsonb,jsonb) to service_role;

do $$
declare name text;
begin
  foreach name in array array['billing_settings','billing_catalog_items','billing_invoices','billing_credit_notes','reward_delivery_requests','kv_store_3a123995']
  loop
    execute format('create trigger perklyn_worker_audit after insert or update or delete on public.%I for each row execute function public.perklyn_worker_audit_write()',name);
  end loop;
end $$;
