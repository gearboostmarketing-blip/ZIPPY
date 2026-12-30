-- Permanent change history: every add, change and delete, who did it and when. Nobody can edit it, admins included.
-- NEW SERVER ONLY. Safe to run more than once.
begin;
create table if not exists public.history (
  n bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  org_id uuid not null, location_id uuid, table_name text not null, record_id text not null,
  action text not null check (action in ('add','change','delete','restore')),
  by_member uuid, by_name text,
  before jsonb, after jsonb
);
create index if not exists history_record on public.history (record_id, n);
create or replace function public.write_history() returns trigger language plpgsql security definer set search_path = public as
$$ declare o jsonb; w jsonb; act text; begin
  if tg_op <> 'INSERT' then o := to_jsonb(old) - 'updated_at' - 'updated_by'; end if;
  if tg_op <> 'DELETE' then w := to_jsonb(new) - 'updated_at' - 'updated_by'; end if;
  if tg_op = 'UPDATE' and o = w then return null; end if;                      -- saved again with nothing changed
  act := case when tg_op = 'INSERT' then 'add' when tg_op = 'DELETE' then 'delete'
    when coalesce((w->>'deleted')::boolean,false) and not coalesce((o->>'deleted')::boolean,false) then 'delete'
    when coalesce((o->>'deleted')::boolean,false) and not coalesce((w->>'deleted')::boolean,false) then 'restore' else 'change' end;
  insert into history (org_id, location_id, table_name, record_id, action, by_member, by_name, before, after)
    values ((coalesce(w,o)->>'org_id')::uuid, (coalesce(w,o)->>'location_id')::uuid, tg_table_name, coalesce(w,o)->>'id', act, my_member_id(), (select name from members where id = my_member_id()), o, w);
  return null;
end $$;
drop trigger if exists history_records on public.records;
create trigger history_records after insert or update or delete on public.records for each row execute function public.write_history();
drop trigger if exists history_members on public.members;
create trigger history_members after insert or update or delete on public.members for each row execute function public.write_history();
drop trigger if exists history_locations on public.locations;
create trigger history_locations after insert or update or delete on public.locations for each row execute function public.write_history();
create or replace function public.no_changes() returns trigger language plpgsql as $$ begin raise exception 'The history can only be added to.'; end $$;
drop trigger if exists history_locked on public.history;
create trigger history_locked before update or delete on public.history for each row execute function public.no_changes();
drop trigger if exists history_no_empty on public.history;
create trigger history_no_empty before truncate on public.history for each statement execute function public.no_changes();
alter table public.history enable row level security;
drop policy if exists h_read on public.history;
create policy h_read on public.history for select using (org_id = my_org() and my_role() in ('admin','bookkeeper')
  and (my_locality() is null or (location_id is not null and can_book(location_id))));
grant select on public.history to authenticated; revoke all on public.history from anon;
commit;
