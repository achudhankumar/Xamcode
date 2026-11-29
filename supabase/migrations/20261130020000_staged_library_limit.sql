-- Enforce cross-worker capacity at insert time, independent of usage events.
-- No existing row is removed, and updating existing studies remains possible.
create or replace function public.xc_check_staged_library_insert()
returns trigger language plpgsql set search_path = '' as $$
declare
  capacity integer := coalesce((new.payload ->> '_libraryLimit')::integer, 50);
begin
  if capacity not between 1 and 1000 then
    raise exception 'Invalid saved-study limit' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.owner, 0));
  if (select count(*) from public.xc_staged_studies where owner = new.owner) >= capacity then
    raise exception 'STAGED_LIBRARY_FULL' using errcode = 'PT409';
  end if;
  return new;
end;
$$;

revoke all on function public.xc_check_staged_library_insert() from public, anon, authenticated;
drop trigger if exists xc_staged_library_insert on public.xc_staged_studies;
create trigger xc_staged_library_insert before insert on public.xc_staged_studies
  for each row execute function public.xc_check_staged_library_insert();
