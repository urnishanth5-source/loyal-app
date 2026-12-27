create table public.business_storefronts (
  business_id bigint primary key check (business_id > 0),
  owner_id uuid not null references auth.users(id) on delete cascade,
  slug text not null unique check (
    char_length(slug) between 3 and 40 and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    and slug not in ('admin','api','assets','icons','pricing','download','dowload','organization','delete-account','delete-account-request','privacy-policy')
  ),
  draft jsonb not null,
  published jsonb,
  revision integer not null default 1,
  draft_updated_at timestamptz not null default now(),
  published_at timestamptz,
  check ((published is null) = (published_at is null))
);

create table public.business_storefront_media (
  business_id bigint not null references public.business_storefronts(business_id) on delete cascade,
  id uuid not null,
  created_at timestamptz not null default now(),
  primary key (business_id, id)
);

alter table public.business_storefronts enable row level security;
alter table public.business_storefront_media enable row level security;
revoke all on public.business_storefronts, public.business_storefront_media from public, anon, authenticated;
grant select, insert, update, delete on public.business_storefronts, public.business_storefront_media to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('storefront-media', 'storefront-media', false, 700000, array['image/jpeg','image/png','image/webp']);

create function public.storefront_document_media(doc jsonb) returns setof uuid
language sql immutable set search_path = '' as $$
  select nullif(photo->>'id','')::uuid
  from (
    select doc->'logo' as photo union all select doc->'hero' union all
    select jsonb_array_elements(p->'photos') from jsonb_array_elements(doc->'products') as products(p)
  ) refs where photo->>'id' is not null
$$;

create function public.check_storefront_media() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (
    select id from public.storefront_document_media(new.draft) as refs(id)
    union
    select id from public.storefront_document_media(new.published) as refs(id)
    except select id from public.business_storefront_media where business_id = new.business_id
  ) then
    raise exception using errcode = '23503', message = 'Storefront media missing';
  end if;
  return new;
end;
$$;
create trigger check_storefront_media before update on public.business_storefronts
for each row execute function public.check_storefront_media();

create function public.reserve_storefront_media(p_business bigint, p_id uuid) returns boolean
language plpgsql set search_path = '' as $$
begin
  perform 1 from public.business_storefronts where business_id = p_business for update;
  if not found or (select count(*) from public.business_storefront_media where business_id = p_business) >= 1562 then return false; end if;
  insert into public.business_storefront_media(business_id, id) values (p_business, p_id);
  return true;
end;
$$;

create function public.clean_storefront_media(p_business bigint) returns setof uuid
language plpgsql set search_path = '' as $$
declare site public.business_storefronts%rowtype;
begin
  select * into site from public.business_storefronts where business_id = p_business for update;
  return query delete from public.business_storefront_media as media
    where media.business_id = p_business and media.created_at < now() - interval '1 day'
      and not exists (select from public.storefront_document_media(site.draft) refs(id) where refs.id = media.id)
      and not exists (select from public.storefront_document_media(site.published) refs(id) where refs.id = media.id)
    returning media.id;
end;
$$;

revoke execute on function public.reserve_storefront_media(bigint, uuid), public.clean_storefront_media(bigint) from public, anon, authenticated;
grant execute on function public.reserve_storefront_media(bigint, uuid), public.clean_storefront_media(bigint) to service_role;
