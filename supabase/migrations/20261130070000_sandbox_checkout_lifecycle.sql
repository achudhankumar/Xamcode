-- Keep financial attempts, but allow at most one open checkout per owner.
alter table public.xc_sandbox_checkouts drop constraint xc_sandbox_checkouts_pkey;
alter table public.xc_sandbox_checkouts add primary key (id);
alter table public.xc_sandbox_checkouts drop constraint xc_sandbox_checkouts_id_key;
alter table public.xc_sandbox_checkouts add column state text not null default 'reserved'
  check (state in ('reserved','dispatching','bound','failed','abandoned','closed'));
alter table public.xc_sandbox_checkouts add column closed_at timestamptz;
revoke delete on public.xc_sandbox_checkouts from service_role;
-- Pre-migration unbound claims may already have reached Razorpay.
update public.xc_sandbox_checkouts set state=case when subscription_id is null then 'dispatching' else 'bound' end;
create unique index xc_one_open_sandbox_checkout on public.xc_sandbox_checkouts(owner)
  where state in ('reserved','dispatching','bound');
create unique index xc_unique_bound_sandbox_subscription on public.xc_sandbox_checkouts(subscription_id)
  where subscription_id is not null;

create or replace function public.xc_claim_sandbox_checkout(p_owner text,p_plan text,p_provider_plan text,p_price integer)
returns jsonb language plpgsql set search_path = '' as $$
declare
  checkout public.xc_sandbox_checkouts%rowtype;
  inserted boolean := false;
  blocked boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner,0));
  update public.xc_sandbox_checkouts set state='abandoned',closed_at=now()
    where owner=p_owner and state='reserved' and created_at<=now()-interval '10 minutes';
  update public.xc_sandbox_checkouts c set state='closed',closed_at=now()
    from public.xc_sandbox_subscriptions s where c.owner=p_owner and c.state='bound'
    and c.subscription_id=s.subscription_id and s.status in ('cancelled','completed','expired')
    and (s.paid_until is null or s.paid_until<=now());
  select * into checkout from public.xc_sandbox_checkouts where owner=p_owner and state in ('reserved','dispatching','bound');
  select exists (select 1 from public.xc_sandbox_subscriptions s where s.owner=p_owner and
    (s.status not in ('cancelled','completed','expired') or s.paid_until>now())) into blocked;
  if checkout.id is null and not blocked then
    insert into public.xc_sandbox_checkouts(owner,plan,provider_plan,price_paise)
      values(p_owner,p_plan,p_provider_plan,p_price) returning * into checkout;
    inserted:=true;
  end if;
  return jsonb_build_array(jsonb_build_object('claimed',inserted,'id',checkout.id,'state',checkout.state,
    'plan',checkout.plan,'link',case when checkout.state='bound' and exists (
      select 1 from public.xc_sandbox_subscriptions s where s.subscription_id=checkout.subscription_id and s.status='created'
    ) then checkout.link end));
end;
$$;

create function public.xc_dispatch_sandbox_checkout(p_owner text,p_id uuid)
returns jsonb language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner,0));
  update public.xc_sandbox_checkouts set state='dispatching' where owner=p_owner and id=p_id and state='reserved'
    and created_at>now()-interval '10 minutes';
  if not found then raise exception 'Checkout claim changed' using errcode='PT409'; end if;
  return '[{"dispatched":true}]'::jsonb;
end;
$$;

-- Only call after definitive provider rejection or operator reconciliation of
-- an ambiguous attempt. The attempted checkout stays in the audit trail.
create function public.xc_fail_sandbox_checkout(p_owner text,p_id uuid)
returns jsonb language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner,0));
  update public.xc_sandbox_checkouts set state='failed',closed_at=now()
    where owner=p_owner and id=p_id and state='dispatching' and subscription_id is null;
  if not found then raise exception 'Checkout claim changed' using errcode='PT409'; end if;
  return '[{"closed":true}]'::jsonb;
end;
$$;

create or replace function public.xc_bind_sandbox_checkout(p_owner text,p_id uuid,p_subscription text,p_link text)
returns jsonb language plpgsql set search_path = '' as $$
declare checkout public.xc_sandbox_checkouts%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner,0));
  select * into checkout from public.xc_sandbox_checkouts where owner=p_owner and id=p_id for update;
  if checkout.state='bound' and checkout.subscription_id=p_subscription then return '[{"bound":true}]'::jsonb; end if;
  if not found or checkout.state<>'dispatching' or checkout.subscription_id is not null then
    raise exception 'Checkout claim changed' using errcode='PT409';
  end if;
  insert into public.xc_sandbox_subscriptions(subscription_id,owner,plan,provider_plan,price_paise)
    values(p_subscription,p_owner,checkout.plan,checkout.provider_plan,checkout.price_paise);
  update public.xc_sandbox_checkouts set subscription_id=p_subscription,link=p_link,state='bound' where id=p_id;
  return '[{"bound":true}]'::jsonb;
end;
$$;

-- Provider observations can close a renewal commitment, but never grant paid time.
create function public.xc_observe_sandbox_terminal(p_owner text,p_subscription text,p_status text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  if p_status not in ('cancelled','completed','expired') or p_status is null then
    raise exception 'Terminal status required' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_owner,0));
  update public.xc_sandbox_subscriptions set status=p_status
    where owner=p_owner and subscription_id=p_subscription;
  if not found then raise exception 'Unknown subscription' using errcode='PT404'; end if;
  return '[{"observed":true}]'::jsonb;
end;
$$;

revoke all on function public.xc_dispatch_sandbox_checkout(text,uuid), public.xc_fail_sandbox_checkout(text,uuid),
  public.xc_observe_sandbox_terminal(text,text,text) from public, anon, authenticated;
grant execute on function public.xc_dispatch_sandbox_checkout(text,uuid), public.xc_fail_sandbox_checkout(text,uuid),
  public.xc_observe_sandbox_terminal(text,text,text) to service_role;

alter table public.xc_sandbox_subscription_events add column outcome text not null default 'recorded';

create or replace function public.xc_apply_sandbox_subscription_event(p_event jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
  subscription public.xc_sandbox_subscriptions%rowtype;
  event_status text := p_event->>'status';
  event_time timestamptz := to_timestamp((p_event->>'occurredAt')::bigint);
  accepted text;
begin
  select * into subscription from public.xc_sandbox_subscriptions where subscription_id=p_event->>'subscriptionId';
  if not found then return '[{"applied":false,"pending":true}]'::jsonb; end if;
  perform pg_advisory_xact_lock(hashtextextended(subscription.owner,0));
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
  if subscription.status in ('cancelled','expired','completed') and event_status<>'charged' then
    update public.xc_sandbox_subscription_events set outcome='terminal' where event_id=accepted;
    return '[{"applied":false}]'::jsonb;
  end if;
  if subscription.last_event_at is not null and (event_time<subscription.last_event_at
      or (event_time=subscription.last_event_at and subscription.status='cancelled')) then
    update public.xc_sandbox_subscription_events set outcome='stale' where event_id=accepted;
    return '[{"applied":false}]'::jsonb;
  end if;
  if event_status='charged' and exists (
    select 1 from public.xc_sandbox_subscriptions other where other.owner=subscription.owner
      and other.subscription_id<>subscription.subscription_id
      and other.paid_from<to_timestamp((p_event->>'end')::bigint)
      and other.paid_until>to_timestamp((p_event->>'start')::bigint)
  ) then
    update public.xc_sandbox_subscription_events set outcome='overlap' where event_id=accepted;
    return '[{"applied":false}]'::jsonb;
  end if;
  if event_status='charged' and (subscription.paid_until is null
      or to_timestamp((p_event->>'end')::bigint)>subscription.paid_until) then
    update public.xc_sandbox_subscriptions set
      status=case when subscription.status in ('cancelled','expired','completed') then subscription.status else 'charged' end,
      last_event_at=event_time,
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
