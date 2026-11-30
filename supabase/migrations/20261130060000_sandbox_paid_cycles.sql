-- Test-only paid cycles are selected from verified sandbox receipts and a
-- catalog mapping injected by the server. Normal UTC usage remains separate.
alter table public.xc_staged_usage add column billing_cycle text;
create index on public.xc_staged_usage(owner,billing_cycle,kind);
create index on public.xc_sandbox_subscriptions(owner,paid_until);

create or replace function public.xc_commit_staged_usage(
  p_owner text, p_id uuid, p_revision integer, p_payload jsonb,
  p_operation text, p_kind text, p_action text, p_limit integer, p_until timestamptz
) returns jsonb language plpgsql set search_path = '' as $$
declare
  period date := date_trunc('month', now() at time zone 'UTC')::date;
  previous public.xc_staged_usage%rowtype;
  saved_revision integer;
  credit uuid;
  paid public.xc_sandbox_subscriptions%rowtype;
  cycle text;
  allowance integer := p_limit;
begin
  if p_owner !~ '^verified_[a-f0-9]{64}$'
    or p_payload ->> 'owner' <> p_owner or p_payload ->> 'id' <> p_id::text
    or p_operation not like p_id::text || ':%' or p_kind not in ('pdfs','lessons','aura')
    or p_action not in ('reserve','extend','complete','release') or p_limit < 1 then
    raise exception 'Invalid staged usage arguments' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_owner, 0));
  if p_revision is null then
    insert into public.xc_staged_studies (owner,id,payload) values (p_owner,p_id,p_payload)
      on conflict do nothing returning revision into saved_revision;
  else
    update public.xc_staged_studies set payload=p_payload, revision=revision+1, updated_at=now()
      where owner=p_owner and id=p_id and revision=p_revision returning revision into saved_revision;
  end if;
  if saved_revision is null then
    raise exception 'Study revision changed' using errcode = 'PT409';
  end if;
  select * into previous from public.xc_staged_usage where owner=p_owner and operation=p_operation;
  if p_action = 'reserve' then
    if jsonb_typeof(p_payload->'_sandboxLimits')='object' then
      select * into paid from public.xc_sandbox_subscriptions
        where owner=p_owner and paid_from<=now() and paid_until>now()
        order by paid_until desc,subscription_id limit 1;
      if found then
        cycle := paid.subscription_id || ':' || extract(epoch from paid.paid_from)::bigint;
        allowance := coalesce((p_payload->'_sandboxLimits'->paid.plan->>p_kind)::integer,p_limit);
      end if;
    end if;
    if previous.state = 'completed' or (previous.state = 'reserved' and previous.reserved_until > now()) then
      raise exception 'Operation already reserved' using errcode = 'PT409';
    end if;
    if (select count(*) from public.xc_staged_usage where owner=p_owner and billing_cycle is not distinct from cycle
        and (cycle is not null or period_start=period)
        and kind=p_kind and referral_award is null and (state='completed' or (state='reserved' and reserved_until > now()))) >= allowance then
      if p_kind='pdfs' and cycle is null then
        update public.xc_staged_usage set referral_award=null
          where owner=p_owner and state='reserved' and reserved_until<=now() and referral_award is not null;
        select a.id into credit from public.xc_referral_awards a
          where a.referrer=p_owner and a.expires_at>now() and not exists (
            select 1 from public.xc_staged_usage u where u.referral_award=a.id and u.state in ('reserved','completed')
          )
          order by a.expires_at,a.id limit 1;
      end if;
      if credit is null then raise exception 'Monthly allowance exhausted' using errcode = 'PT429'; end if;
    end if;
    insert into public.xc_staged_usage(owner,operation,kind,period_start,state,reserved_until,referral_award,billing_cycle)
      values(p_owner,p_operation,p_kind,period,'reserved',p_until,credit,cycle)
      on conflict(owner,operation) do update set period_start=excluded.period_start,
        state='reserved', reserved_until=excluded.reserved_until, referral_award=excluded.referral_award,billing_cycle=excluded.billing_cycle;
  else
    if previous.state is distinct from 'reserved' or (p_action <> 'release' and previous.reserved_until <= now()) then
      raise exception 'Operation reservation missing' using errcode = 'PT409';
    end if;
    update public.xc_staged_usage set
      state=case p_action when 'complete' then 'completed' when 'release' then 'released' else 'reserved' end,
      reserved_until=coalesce(p_until, reserved_until)
      where owner=p_owner and operation=p_operation;
  end if;
  return jsonb_build_array(jsonb_build_object('revision',saved_revision));
end;
$$;
revoke all on function public.xc_commit_staged_usage(text,uuid,integer,jsonb,text,text,text,integer,timestamptz) from public, anon, authenticated;
grant execute on function public.xc_commit_staged_usage(text,uuid,integer,jsonb,text,text,text,integer,timestamptz) to service_role;
