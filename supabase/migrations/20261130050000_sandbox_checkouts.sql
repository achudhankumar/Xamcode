-- Keep test checkout attempts durable across processes and across ambiguous
-- provider responses. This table never grants an entitlement.
create table public.xc_sandbox_checkouts (
  owner text primary key check (owner ~ '^verified_[a-f0-9]{64}$'),
  id uuid not null unique default gen_random_uuid(),
  plan text not null check (plan in ('pro','plus','premium')),
  provider_plan text not null,
  price_paise integer not null check (price_paise>0),
  subscription_id text references public.xc_sandbox_subscriptions(subscription_id),
  link text,
  created_at timestamptz not null default now()
);
alter table public.xc_sandbox_checkouts enable row level security;
revoke all on public.xc_sandbox_checkouts from public, anon, authenticated;
grant select,insert,update,delete on public.xc_sandbox_checkouts to service_role;

create function public.xc_claim_sandbox_checkout(p_owner text,p_plan text,p_provider_plan text,p_price integer)
returns jsonb language plpgsql set search_path = '' as $$
declare
  checkout public.xc_sandbox_checkouts%rowtype;
  inserted boolean;
begin
  insert into public.xc_sandbox_checkouts(owner,plan,provider_plan,price_paise)
    values(p_owner,p_plan,p_provider_plan,p_price)
    on conflict(owner) do nothing returning * into checkout;
  inserted := found;
  if not inserted then
    select * into checkout from public.xc_sandbox_checkouts where owner=p_owner;
  end if;
  return jsonb_build_array(jsonb_build_object('claimed',inserted,'id',checkout.id,
    'plan',checkout.plan,'link',case when exists (
      select 1 from public.xc_sandbox_subscriptions s where s.subscription_id=checkout.subscription_id
      and s.status<>'created'
    ) then null else checkout.link end));
end;
$$;

create function public.xc_bind_sandbox_checkout(p_owner text,p_id uuid,p_subscription text,p_link text)
returns jsonb language plpgsql set search_path = '' as $$
declare checkout public.xc_sandbox_checkouts%rowtype;
begin
  select * into checkout from public.xc_sandbox_checkouts where owner=p_owner and id=p_id for update;
  if not found or checkout.subscription_id is not null then
    raise exception 'Checkout claim changed' using errcode='PT409';
  end if;
  insert into public.xc_sandbox_subscriptions(subscription_id,owner,plan,provider_plan,price_paise)
    values(p_subscription,p_owner,checkout.plan,checkout.provider_plan,checkout.price_paise);
  update public.xc_sandbox_checkouts set subscription_id=p_subscription, link=p_link where owner=p_owner;
  return '[{"bound":true}]'::jsonb;
end;
$$;
revoke all on function public.xc_claim_sandbox_checkout(text,text,text,integer), public.xc_bind_sandbox_checkout(text,uuid,text,text) from public, anon, authenticated;
grant execute on function public.xc_claim_sandbox_checkout(text,text,text,integer), public.xc_bind_sandbox_checkout(text,uuid,text,text) to service_role;
