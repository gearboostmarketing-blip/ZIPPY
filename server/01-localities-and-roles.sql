-- ZIPPY new server: localities, and bookkeepers who can do everything except change saved numbers.
-- NEW SERVER ONLY, after restore.sh has said IDENTICAL. Do not run this on the live Supabase project:
-- ZIPPY v2.7 does not know these rules. Safe to run more than once.
begin;
-- ---------- organisation > locality > location ----------
create table if not exists public.localities (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null,
  currency text not null default 'IQD' check (currency ~ '^[A-Z]{3}$'),   -- the local cash currency, next to US dollars
  timezone text not null default 'Asia/Baghdad',
  settings jsonb not null default '{}'::jsonb,                             -- receipt wording, signatures, reminders
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.locations add column if not exists locality_id uuid references public.localities(id);
-- null = the whole organisation. Otherwise this person only ever sees that locality.
alter table public.members add column if not exists locality_id uuid references public.localities(id);
-- everything that exists today becomes one locality, with today's settings
insert into public.localities (org_id, name, settings)
  select o.id, 'Kurdistan', o.settings from public.orgs o where not exists (select 1 from public.localities y where y.org_id = o.id);
update public.members m set locality_id = (select y.id from public.localities y where y.org_id = m.org_id order by created_at limit 1)
  where m.role <> 'admin' and m.locality_id is null and exists (select 1 from public.locations l where l.org_id = m.org_id and l.locality_id is null);
update public.locations l set locality_id = (select y.id from public.localities y where y.org_id = l.org_id order by created_at limit 1) where l.locality_id is null;
alter table public.locations alter column locality_id set not null;

-- ---------- who may do what ----------
create or replace function public.my_locality() returns uuid language sql stable security definer set search_path = public as
$$ select locality_id from members where user_id = auth.uid() and active $$;
create or replace function public.in_my_scope(y uuid) returns boolean language sql stable security definer set search_path = public as
$$ select coalesce(exists (select 1 from localities where id = y and org_id = my_org()) and (my_locality() is null or my_locality() = y), false) $$;
create or replace function public.can_book(loc uuid) returns boolean language sql stable security definer set search_path = public as
$$ select coalesce(my_role() in ('admin','bookkeeper') and exists (select 1 from locations where id = loc and org_id = my_org() and in_my_scope(locality_id)), false) $$;
create or replace function public.can_manage(mid uuid) returns boolean language sql stable security definer set search_path = public as
$$ select coalesce((select t.org_id = my_org() and (my_locality() is null or t.locality_id = my_locality())
     and (my_role() = 'admin' or (my_role() = 'bookkeeper' and t.role <> 'admin')) from members t where t.id = mid), false) $$;

alter table public.localities enable row level security;
drop policy if exists y_read on public.localities;   create policy y_read on public.localities for select using (in_my_scope(id));
drop policy if exists y_insert on public.localities; create policy y_insert on public.localities for insert with check (org_id = my_org() and my_role() = 'admin' and my_locality() is null);
drop policy if exists y_update on public.localities; create policy y_update on public.localities for update
  using (my_role() in ('admin','bookkeeper') and in_my_scope(id)) with check (org_id = my_org());
grant select, insert, update on public.localities to authenticated;
revoke all on public.localities from anon;

drop policy if exists loc_read on public.locations;
create policy loc_read on public.locations for select using (org_id = my_org() and (can_book(id) or has_location(id)));
drop policy if exists loc_insert on public.locations;
create policy loc_insert on public.locations for insert with check (org_id = my_org() and my_role() in ('admin','bookkeeper') and in_my_scope(locality_id));
drop policy if exists loc_update on public.locations;
create policy loc_update on public.locations for update using (can_book(id)) with check (org_id = my_org() and in_my_scope(locality_id));
drop policy if exists orgs_admin on public.orgs;
create policy orgs_admin on public.orgs for update using (id = my_org() and my_role() = 'admin' and my_locality() is null) with check (id = my_org());

drop policy if exists mem_read on public.members;
create policy mem_read on public.members for select using (org_id = my_org() and (user_id = auth.uid()
  or (my_role() in ('admin','bookkeeper') and (my_locality() is null or locality_id = my_locality()))
  or (my_role() = 'viewer' and member_in_my_locations(id))));
-- people are only added and changed through the functions below
drop policy if exists mem_insert on public.members; drop policy if exists mem_update on public.members;
drop policy if exists ml_insert on public.member_locations; drop policy if exists ml_delete on public.member_locations;
drop policy if exists ml_read on public.member_locations;
create policy ml_read on public.member_locations for select using (member_id = my_member_id() or can_book(location_id) or has_location(location_id));

-- ---------- bookkeepers can add, but a saved number only changes when an admin changes it ----------
create or replace function public.lock_numbers() returns trigger language plpgsql security definer set search_path = public as
$$ declare k text; begin
  if my_role() is distinct from 'bookkeeper' then return new; end if;
  if new.deleted is distinct from old.deleted or new.kind <> old.kind or new.location_id <> old.location_id then
    raise exception 'Only an admin can delete, restore or move a saved line.'; end if;
  if new.kind = 'meta' then
    if not coalesce(new.data->'monthRates','{}') @> coalesce(old.data->'monthRates','{}')
       or (coalesce(old.data->'opening','null') <> 'null' and new.data->'opening' is distinct from old.data->'opening') then
      raise exception 'Only an admin can change a saved exchange rate or starting cash.'; end if;
    return new;
  end if;
  if new.person_id is distinct from old.person_id then raise exception 'Only an admin can move an advance to someone else.'; end if;
  foreach k in array case when new.kind = 'count' then array['iqd','usd','local','date','when'] else array['amount','currency','type','date','personId'] end loop
    if new.data->k is distinct from old.data->k then raise exception 'Only an admin can change a saved number (%).', k; end if;
  end loop;
  if coalesce((new.data->>'reimb')::boolean,false) <> coalesce((old.data->>'reimb')::boolean,false) then
    raise exception 'Only an admin can change whether a line came from an advance.'; end if;
  return new;
end $$;
drop trigger if exists lock_numbers on public.records;
create trigger lock_numbers before update on public.records for each row execute function public.lock_numbers();

-- never leave the organisation without an admin who can see all of it
create or replace function public.keep_an_admin() returns trigger language plpgsql security definer set search_path = public as
$$ begin
  if old.role = 'admin' and old.active and old.locality_id is null and (new.role <> 'admin' or not new.active or new.locality_id is not null)
     and not exists (select 1 from members where org_id = old.org_id and role = 'admin' and active and locality_id is null and id <> old.id) then
    raise exception 'This is the last admin for the whole organisation. Make someone else one first.'; end if;
  return new;
end $$;

-- ---------- people ----------
create or replace function public.check_person(p_role text, p_locality uuid, p_locations uuid[]) returns void
  language plpgsql stable security definer set search_path = public as
$$ declare loc uuid; begin
  if my_role() is null or my_role() not in ('admin','bookkeeper') then raise exception 'Only admins and bookkeepers can manage people.'; end if;
  if p_role not in ('admin','bookkeeper','staff','viewer') then raise exception 'Unknown role.'; end if;
  if p_role = 'admin' and my_role() <> 'admin' then raise exception 'Only an admin can make someone an admin.'; end if;
  if p_locality is null and my_locality() is not null then raise exception 'You can only give access to your own locality.'; end if;
  if p_locality is null and p_role <> 'admin' and my_role() <> 'admin' then raise exception 'Pick a locality.'; end if;
  if p_locality is not null and not in_my_scope(p_locality) then raise exception 'You can only give access to your own locality.'; end if;
  if p_role in ('staff','viewer') and coalesce(array_length(p_locations,1),0) = 0 then raise exception 'Pick at least one location.'; end if;
  foreach loc in array coalesce(p_locations,'{}') loop
    if not can_book(loc) or (p_locality is not null and (select locality_id from locations where id = loc) <> p_locality) then
      raise exception 'That location is not in this locality.'; end if;
  end loop;
end $$;
drop function if exists public.add_person(text,text,text,uuid[]);
create or replace function public.add_person(p_name text, p_role text, p_email text, p_locations uuid[], p_locality uuid default null)
  returns json language plpgsql security definer set search_path = public as
$$ declare m uuid; tok text; y uuid := p_locality; begin
  -- older apps don't send a locality: use the caller's, or the first location's, unless it is an admin
  if y is null and p_role <> 'admin' then y := coalesce(my_locality(), (select locality_id from locations where id = p_locations[1])); end if;
  if y is null then y := my_locality(); end if;
  perform check_person(p_role, y, p_locations);
  insert into members (org_id, name, email, role, locality_id) values (my_org(), trim(p_name), nullif(trim(p_email),''), p_role, y) returning id into m;
  insert into member_locations select m, unnest(coalesce(p_locations,'{}'));
  insert into invites (org_id, member_id, created_by) values (my_org(), m, auth.uid()) returning token into tok;
  return json_build_object('member_id', m, 'token', tok);
end $$;
drop function if exists public.update_person(uuid,text,text,text,boolean,uuid[]);
create or replace function public.update_person(mid uuid, p_name text, p_role text, p_email text, p_active boolean, p_locations uuid[], p_locality uuid default null)
  returns boolean language plpgsql security definer set search_path = public as
$$ declare t members%rowtype; y uuid; begin
  if not can_manage(mid) then raise exception 'You can''t change this person.'; end if;
  select * into t from members where id = mid; y := coalesce(p_locality, t.locality_id);
  if mid = my_member_id() and p_role <> t.role then raise exception 'You can''t change your own role.'; end if;
  perform check_person(p_role, y, p_locations);
  update members set name = coalesce(nullif(trim(p_name),''), name), role = p_role, email = nullif(trim(p_email),''), active = p_active, locality_id = y where id = mid;
  delete from member_locations where member_id = mid;
  insert into member_locations select mid, unnest(coalesce(p_locations,'{}')) on conflict do nothing;
  return true;
end $$;
create or replace function public.create_invite(member uuid) returns text language plpgsql security definer set search_path = public as
$$ declare tok text; begin
  if not can_manage(member) then raise exception 'You can''t invite this person.'; end if;
  delete from invites where member_id = member and used_at is null;
  insert into invites (org_id, member_id, created_by) values (my_org(), member, auth.uid()) returning token into tok;
  return tok;
end $$;
create or replace function public.whoami() returns json language sql stable security definer set search_path = public as
$$ select json_build_object(
    'member', (select row_to_json(m) from members m where m.user_id = auth.uid() and m.active),
    'org', (select row_to_json(o) from orgs o where o.id = my_org()),
    'localities', coalesce((select json_agg(row_to_json(y) order by y.created_at) from localities y where in_my_scope(y.id)
                  or exists (select 1 from locations l where l.locality_id = y.id and has_location(l.id))), '[]'::json),
    'locations', coalesce((select json_agg(row_to_json(l) order by l.created_at) from locations l where l.org_id = my_org() and (can_book(l.id) or has_location(l.id))), '[]'::json),
    'people', coalesce((select json_agg(json_build_object('id', m.id, 'name', m.name, 'email', m.email, 'role', m.role, 'active', m.active,
                  'joined', m.user_id is not null, 'locality_id', m.locality_id,
                  'locations', (select coalesce(json_agg(ml.location_id), '[]'::json) from member_locations ml where ml.member_id = m.id)) order by m.name)
                  from members m where m.org_id = my_org() and (m.user_id = auth.uid()
                    or (my_role() in ('admin','bookkeeper') and (my_locality() is null or m.locality_id = my_locality() or m.locality_id is null))
                    or (my_role() = 'viewer' and member_in_my_locations(m.id)))), '[]'::json)) $$;
revoke execute on function public.check_person(text,uuid,uuid[]) from public;
grant execute on function public.add_person(text,text,text,uuid[],uuid), public.update_person(uuid,text,text,text,boolean,uuid[],uuid) to authenticated;
commit;
