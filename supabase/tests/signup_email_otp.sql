begin;

do $$
declare
  first_id uuid := gen_random_uuid();
  second_id uuid := gen_random_uuid();
  third_id uuid := gen_random_uuid();
  fourth_id uuid := gen_random_uuid();
begin
  if has_function_privilege('anon', 'public.perklyn_issue_signup_email_code(text,uuid,text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.perklyn_consume_signup_email_code(text,uuid,text,text)', 'execute')
    or has_table_privilege('authenticated', 'public.signup_email_challenges', 'select')
    then raise exception 'Signup email storage or RPCs are exposed to client roles'; end if;
  if not perklyn_issue_signup_email_code('example',first_id,'customer-scope','digest-a')
    then raise exception 'Could not issue the first challenge'; end if;
  if perklyn_issue_signup_email_code('example',second_id,'business-scope','digest-b')
    then raise exception 'An address should have one resend cooldown across roles'; end if;
  if perklyn_consume_signup_email_code('other',first_id,'customer-scope','digest-a') <> 'expired'
    or perklyn_consume_signup_email_code('example',first_id,'other-scope','digest-a') <> 'expired'
    then raise exception 'A code could be used on another identity'; end if;
  for attempt in 1..4 loop
    if perklyn_consume_signup_email_code('example',first_id,'customer-scope','wrong') <> 'invalid'
      then raise exception 'Wrong code should decrement the remaining attempts'; end if;
  end loop;
  if perklyn_consume_signup_email_code('example',first_id,'customer-scope','wrong') <> 'locked'
    or perklyn_consume_signup_email_code('example',first_id,'customer-scope','digest-a') <> 'locked'
    then raise exception 'Correct code was accepted after exhausting attempts'; end if;

  update signup_email_challenges set resend_at = clock_timestamp() - interval '1 second' where email_key = 'example';
  if not perklyn_issue_signup_email_code('example',second_id,'business-scope','digest-b')
    then raise exception 'Could not replace a challenge after the cooldown'; end if;
  if perklyn_consume_signup_email_code('example',first_id,'customer-scope','digest-a') <> 'expired'
    or perklyn_consume_signup_email_code('example',second_id,'business-scope','digest-b') <> 'ok'
    or perklyn_consume_signup_email_code('example',second_id,'business-scope','digest-b') <> 'expired'
    then raise exception 'Resend did not revoke the prior challenge or enforce single use'; end if;

  perform perklyn_issue_signup_email_code('expired',third_id,'customer-scope','digest-c');
  update signup_email_challenges set expires_at = clock_timestamp() - interval '2 days' where email_key = 'expired';
  if perklyn_consume_signup_email_code('expired',third_id,'customer-scope','digest-c') <> 'expired'
    then raise exception 'Expired code was accepted'; end if;
  perform perklyn_issue_signup_email_code('new',fourth_id,'customer-scope','digest-d');
  if exists (select from signup_email_challenges where email_key = 'expired')
    then raise exception 'Expired challenge retention was not enforced'; end if;
end;
$$;

rollback;
