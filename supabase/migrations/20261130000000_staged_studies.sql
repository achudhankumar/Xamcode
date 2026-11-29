-- Private staged study records. Browsers never access this table directly.
create table if not exists public.xc_staged_studies (
  owner text not null check (owner ~ '^verified_[a-f0-9]{64}$'),
  id uuid not null,
  revision integer not null default 1 check (revision > 0),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  updated_at timestamptz not null default now(),
  primary key (owner, id)
);

alter table public.xc_staged_studies enable row level security;
revoke all on table public.xc_staged_studies from public, anon, authenticated;
grant select, insert, update, delete on table public.xc_staged_studies to service_role;
