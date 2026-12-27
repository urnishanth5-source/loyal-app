begin;

do $$
declare
  owner uuid := 'c07a1d90-4464-4a54-937a-506992841eef';
  image uuid := '50f00339-d398-46ac-bd2f-67501ed4b12a';
  draft jsonb := '{"name":"Market","products":[]}'::jsonb;
  snapshot jsonb := '{"name":"Published","products":[]}'::jsonb;
begin
  insert into auth.users(id) values (owner);
  insert into public.business_storefronts (business_id, owner_id, slug, draft)
  values (70450001, owner, 'storefront-test', draft);
  begin
    insert into public.business_storefronts (business_id, owner_id, slug, draft) values (70450002, owner, 'storefront-test', draft);
    raise exception 'Duplicate slug accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.business_storefronts (business_id, owner_id, slug, draft) values (70450002, owner, 'admin', draft);
    raise exception 'Reserved slug accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.business_storefronts (business_id, owner_id, slug, draft) values (70450001, owner, 'another-storefront', draft);
    raise exception 'Second website for one business accepted';
  exception when unique_violation then null;
  end;
  if has_table_privilege('anon', 'public.business_storefronts', 'select')
     or has_table_privilege('authenticated', 'public.business_storefronts', 'update')
     or has_table_privilege('authenticated', 'public.business_storefront_media', 'select')
     or has_function_privilege('anon', 'public.clean_storefront_media(bigint)', 'execute') then
    raise exception 'Storefront data or media operations exposed';
  end if;
  if not public.reserve_storefront_media(70450001, image) then raise exception 'Could not reserve image'; end if;
  update public.business_storefronts set published = snapshot || jsonb_build_object('logo', jsonb_build_object('id', image)), published_at = now() where business_id = 70450001;
  update public.business_storefronts set draft = '{"name":"Changed privately","products":[]}' where business_id = 70450001;
  if (select published->>'name' from public.business_storefronts where business_id = 70450001) <> 'Published' then raise exception 'Draft replaced live snapshot'; end if;
  update public.business_storefront_media set created_at = now() - interval '2 days' where id = image;
  if exists (select from public.clean_storefront_media(70450001)) then raise exception 'Removed published image'; end if;
  update public.business_storefronts set published = null, published_at = null where business_id = 70450001;
  if not exists (select from public.clean_storefront_media(70450001) as removed(id) where id = image) then raise exception 'Unused media was not cleaned'; end if;
  begin
    update public.business_storefronts set draft = business_storefronts.draft || jsonb_build_object('logo', jsonb_build_object('id', image)) where business_id = 70450001;
    raise exception 'Missing media accepted';
  exception when foreign_key_violation then null;
  end;
end;
$$;

rollback;
