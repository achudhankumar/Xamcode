-- Referral codes and grants are private to the application service.
create table public.xc_referral_codes (
  owner text primary key check (owner ~ '^verified_[a-f0-9]{64}$'),
  code uuid not null unique default gen_random_uuid()
);
create table public.xc_referral_awards (
  id uuid primary key default gen_random_uuid(),
  referrer text not null references public.xc_referral_codes(owner),
  claimant text not null unique check (claimant ~ '^verified_[a-f0-9]{64}$' and claimant <> referrer),
  identity_digest text not null unique check (identity_digest ~ '^[a-f0-9]{64}$'),
  awarded_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '720 hours')
);
create index on public.xc_referral_awards(referrer, awarded_at);
alter table public.xc_referral_codes enable row level security;
alter table public.xc_referral_awards enable row level security;
revoke all on public.xc_referral_codes, public.xc_referral_awards from public, anon, authenticated;
grant select, insert, update on public.xc_referral_codes, public.xc_referral_awards to service_role;

alter table public.xc_staged_usage add column referral_award uuid references public.xc_referral_awards(id);
create unique index xc_referral_credit_once on public.xc_staged_usage(referral_award)
  where referral_award is not null and state in ('reserved','completed');

create function public.xc_referral_profile(p_owner text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  invite uuid;
begin
  insert into public.xc_referral_codes(owner) values(p_owner) on conflict (owner) do nothing;
  select code into invite from public.xc_referral_codes where owner=p_owner;
  return jsonb_build_array(jsonb_build_object('code',invite,'credits',coalesce((
    select jsonb_agg(jsonb_build_object('expiresAt',a.expires_at,
      'state',case when u.state='completed' then 'used' when a.expires_at<=now() then 'expired'
        when u.state='reserved' and u.reserved_until>now() then 'reserved' else 'available' end)
      order by a.awarded_at desc)
    from (select * from public.xc_referral_awards where referrer=p_owner order by awarded_at desc limit 100) a
    left join public.xc_staged_usage u on u.referral_award=a.id and u.state in ('reserved','completed')
  ),'[]'::jsonb)));
end;
$$;

-- Called only after the server verifies a fresh provider signup and invite.
create function public.xc_award_referral(p_code uuid, p_claimant text, p_identity_digest text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  owner_id text;
  awarded uuid;
  utc_start timestamptz := date_trunc('month',now() at time zone 'UTC') at time zone 'UTC';
begin
  select owner into owner_id from public.xc_referral_codes where code=p_code;
  if owner_id is null or owner_id=p_claimant then return '[{"awarded":false}]'::jsonb; end if;
  perform pg_advisory_xact_lock(hashtextextended(owner_id,0));
  if (select count(*) from public.xc_referral_awards where referrer=owner_id and awarded_at>=utc_start) >= 3 then
    return '[{"awarded":false}]'::jsonb;
  end if;
  insert into public.xc_referral_awards(referrer,claimant,identity_digest) values(owner_id,p_claimant,p_identity_digest)
    on conflict do nothing returning id into awarded;
  return jsonb_build_array(jsonb_build_object('awarded',awarded is not null));
end;
$$;
revoke all on function public.xc_referral_profile(text), public.xc_award_referral(uuid,text,text) from public, anon, authenticated;
grant execute on function public.xc_referral_profile(text), public.xc_award_referral(uuid,text,text) to service_role;

create or replace function public.xc_commit_staged_usage(
  p_owner text, p_id uuid, p_revision integer, p_payload jsonb,
  p_operation text, p_kind text, p_action text, p_limit integer, p_until timestamptz
) returns jsonb language plpgsql set search_path = '' as $$
declare
  period date := date_trunc('month', now() at time zone 'UTC')::date;
  previous public.xc_staged_usage%rowtype;
  saved_revision integer;
  credit uuid;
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
    if previous.state = 'completed' or (previous.state = 'reserved' and previous.reserved_until > now()) then
      raise exception 'Operation already reserved' using errcode = 'PT409';
    end if;
    if (select count(*) from public.xc_staged_usage where owner=p_owner and period_start=period
        and kind=p_kind and referral_award is null and (state='completed' or (state='reserved' and reserved_until > now()))) >= p_limit then
      if p_kind='pdfs' then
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
    insert into public.xc_staged_usage(owner,operation,kind,period_start,state,reserved_until,referral_award)
      values(p_owner,p_operation,p_kind,period,'reserved',p_until,credit)
      on conflict(owner,operation) do update set period_start=excluded.period_start,
        state='reserved', reserved_until=excluded.reserved_until, referral_award=excluded.referral_award;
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
