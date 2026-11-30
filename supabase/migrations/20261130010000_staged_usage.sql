-- Private transaction boundary for staged record writes and allowance events.
create table if not exists public.xc_staged_usage (
  owner text not null check (owner ~ '^verified_[a-f0-9]{64}$'),
  operation text not null,
  kind text not null check (kind in ('pdfs','lessons','aura')),
  period_start date not null,
  state text not null check (state in ('reserved','completed','released')),
  reserved_until timestamptz not null,
  primary key (owner, operation)
);
create index if not exists xc_staged_usage_period on public.xc_staged_usage(owner, period_start, kind);
alter table public.xc_staged_usage enable row level security;
revoke all on public.xc_staged_usage from public, anon, authenticated;
grant select, insert, update, delete on public.xc_staged_usage to service_role;

create or replace function public.xc_commit_staged_usage(
  p_owner text, p_id uuid, p_revision integer, p_payload jsonb,
  p_operation text, p_kind text, p_action text, p_limit integer, p_until timestamptz
) returns jsonb language plpgsql set search_path = '' as $$
declare
  period date := date_trunc('month', now() at time zone 'UTC')::date;
  previous public.xc_staged_usage%rowtype;
  saved_revision integer;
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
        and kind=p_kind and (state='completed' or (state='reserved' and reserved_until > now()))) >= p_limit then
      raise exception 'Monthly allowance exhausted' using errcode = 'PT429';
    end if;
    insert into public.xc_staged_usage(owner,operation,kind,period_start,state,reserved_until)
      values(p_owner,p_operation,p_kind,period,'reserved',p_until)
      on conflict(owner,operation) do update set period_start=excluded.period_start,
        state='reserved', reserved_until=excluded.reserved_until;
  else
    if previous.state is distinct from 'reserved' then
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
