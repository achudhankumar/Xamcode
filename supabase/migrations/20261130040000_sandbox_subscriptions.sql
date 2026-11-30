-- Deliberately sandbox-only. The application does not route checkout or grant
-- public paid quotas from this table.
create table public.xc_sandbox_subscriptions (
  subscription_id text primary key check (subscription_id ~ '^sub_[A-Za-z0-9]+$'),
  owner text not null check (owner ~ '^verified_[a-f0-9]{64}$'),
  plan text not null check (plan in ('pro','plus','premium')),
  provider_plan text not null check (provider_plan ~ '^plan_[A-Za-z0-9]+$'),
  price_paise integer not null check (price_paise > 0),
  paid_from timestamptz,
  paid_until timestamptz,
  status text not null default 'created',
  last_event_at timestamptz
);
create table public.xc_sandbox_subscription_events (
  event_id text primary key,
  digest text not null unique,
  payment_id text unique,
  subscription_id text not null references public.xc_sandbox_subscriptions(subscription_id)
);
alter table public.xc_sandbox_subscriptions enable row level security;
alter table public.xc_sandbox_subscription_events enable row level security;
revoke all on public.xc_sandbox_subscriptions, public.xc_sandbox_subscription_events from public, anon, authenticated;
grant select,insert,update on public.xc_sandbox_subscriptions, public.xc_sandbox_subscription_events to service_role;

create function public.xc_apply_sandbox_subscription_event(p_event jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
  subscription public.xc_sandbox_subscriptions%rowtype;
  event_status text := p_event->>'status';
  event_time timestamptz := to_timestamp((p_event->>'occurredAt')::bigint);
  accepted text;
begin
  select * into subscription from public.xc_sandbox_subscriptions
    where subscription_id=p_event->>'subscriptionId' for update;
  if not found or subscription.provider_plan is distinct from p_event->>'providerPlan' then
    return '[{"applied":false}]'::jsonb;
  end if;
  if event_status not in ('charged','cancelled','pending','halted') or event_status is null or event_time is null then
    return '[{"applied":false}]'::jsonb;
  end if;
  if event_status='charged' and ((p_event->>'amountPaise')::integer is distinct from subscription.price_paise
      or (p_event->>'paymentId') is null or (p_event->>'start') is null or (p_event->>'end') is null
      or (p_event->>'start')::bigint >= (p_event->>'end')::bigint) then
    return '[{"applied":false}]'::jsonb;
  end if;
  insert into public.xc_sandbox_subscription_events(event_id,digest,payment_id,subscription_id)
    values(p_event->>'eventId',p_event->>'digest',p_event->>'paymentId',subscription.subscription_id)
    on conflict do nothing returning event_id into accepted;
  if accepted is null then return '[{"applied":false}]'::jsonb; end if;
  if subscription.last_event_at is not null and (event_time<subscription.last_event_at
      or (event_time=subscription.last_event_at and subscription.status='cancelled')) then
    return '[{"applied":false}]'::jsonb;
  end if;
  if event_status='charged' and (subscription.paid_until is null
      or to_timestamp((p_event->>'end')::bigint)>subscription.paid_until) then
    update public.xc_sandbox_subscriptions set status='charged',last_event_at=event_time,
      paid_from=to_timestamp((p_event->>'start')::bigint),paid_until=to_timestamp((p_event->>'end')::bigint)
      where subscription_id=subscription.subscription_id;
  elsif event_status<>'charged' then
    update public.xc_sandbox_subscriptions set status=event_status,last_event_at=event_time
      where subscription_id=subscription.subscription_id;
  end if;
  return '[{"applied":true}]'::jsonb;
end;
$$;
revoke all on function public.xc_apply_sandbox_subscription_event(jsonb) from public, anon, authenticated;
grant execute on function public.xc_apply_sandbox_subscription_event(jsonb) to service_role;
