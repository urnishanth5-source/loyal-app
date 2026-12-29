create table public.signup_email_challenges (
  email_key text primary key,
  challenge_id uuid not null,
  scope_key text not null,
  code_digest text not null,
  expires_at timestamptz not null,
  resend_at timestamptz not null,
  attempts_left integer not null check (attempts_left between 0 and 5),
  consumed_at timestamptz
);

alter table public.signup_email_challenges enable row level security;
revoke all on public.signup_email_challenges from public, anon, authenticated;
create index signup_email_challenges_expiry_idx on public.signup_email_challenges(expires_at);

create function public.perklyn_issue_signup_email_code(p_email_key text, p_challenge uuid, p_scope text, p_digest text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.signup_email_challenges where email_key in (
    select email_key from public.signup_email_challenges
    where expires_at < clock_timestamp() - interval '1 day'
    order by expires_at limit 100 for update skip locked
  );
  insert into public.signup_email_challenges as current_code
    (email_key, challenge_id, scope_key, code_digest, expires_at, resend_at, attempts_left)
  values (p_email_key, p_challenge, p_scope, p_digest,
    clock_timestamp() + interval '10 minutes', clock_timestamp() + interval '1 minute', 5)
  on conflict (email_key) do update set
    challenge_id = excluded.challenge_id, scope_key = excluded.scope_key,
    code_digest = excluded.code_digest, expires_at = excluded.expires_at,
    resend_at = excluded.resend_at, attempts_left = 5, consumed_at = null
  where current_code.resend_at <= clock_timestamp();
  return found;
end;
$$;

create function public.perklyn_consume_signup_email_code(p_email_key text, p_challenge uuid, p_scope text, p_digest text)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare
  challenge public.signup_email_challenges%rowtype;
begin
  select * into challenge from public.signup_email_challenges
    where email_key = p_email_key and challenge_id = p_challenge and scope_key = p_scope for update;
  if not found or challenge.consumed_at is not null or challenge.expires_at <= clock_timestamp() then
    return 'expired';
  end if;
  if challenge.attempts_left = 0 then return 'locked'; end if;
  if challenge.code_digest is distinct from p_digest then
    update public.signup_email_challenges set attempts_left = attempts_left - 1 where email_key = p_email_key;
    return case when challenge.attempts_left = 1 then 'locked' else 'invalid' end;
  end if;
  update public.signup_email_challenges
    set consumed_at = clock_timestamp(), code_digest = '' where email_key = p_email_key;
  return 'ok';
end;
$$;

revoke all on function public.perklyn_issue_signup_email_code(text,uuid,text,text),
  public.perklyn_consume_signup_email_code(text,uuid,text,text) from public, anon, authenticated;
grant execute on function public.perklyn_issue_signup_email_code(text,uuid,text,text),
  public.perklyn_consume_signup_email_code(text,uuid,text,text) to service_role;
