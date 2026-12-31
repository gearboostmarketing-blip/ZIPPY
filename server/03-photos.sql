-- Emails: the connected Google account, what each person wants, and what was already sent. Only ZIPPY's own server can read these.
begin;
create table if not exists public.mail_connection (org_id uuid primary key references public.orgs(id) on delete cascade, address text not null, refresh_token text not null, connected_by uuid references public.members(id) on delete set null, connected_at timestamptz not null default now(), last_error text);
create table if not exists public.mail_state (state text primary key, org_id uuid not null references public.orgs(id) on delete cascade, member_id uuid references public.members(id) on delete cascade, created_at timestamptz not null default now());
create table if not exists public.notify_prefs (member_id uuid primary key references public.members(id) on delete cascade, org_id uuid not null references public.orgs(id) on delete cascade, prefs jsonb not null);
create table if not exists public.notify_sent (member_id uuid not null references public.members(id) on delete cascade, key text not null, at timestamptz not null default now(), primary key (member_id, key));
create table if not exists public.notify_seen (org_id uuid primary key references public.orgs(id) on delete cascade, data jsonb not null);
do $$ declare t text; begin foreach t in array array['mail_connection','mail_state','notify_prefs','notify_sent','notify_seen'] loop execute format('alter table public.%I enable row level security',t); execute format('revoke all on public.%I from anon, authenticated',t); end loop; end $$;
commit;
-- Who may add or see a receipt photo. Path: organisation/location/person/file.jpg
begin;
create or replace function public.photo_ok(p text, writing boolean) returns boolean language plpgsql stable security definer set search_path = public as
$$ declare a text[] := string_to_array(p,'/'); begin
  if my_role() is null or p !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9_-]{1,80}\.(jpg|jpeg|png)$' or a[1]::uuid is distinct from my_org() then return false; end if;
  if can_book(a[2]::uuid) then return true; end if;
  if a[3]::uuid = my_member_id() then return not writing or (my_role() = 'staff' and has_location(a[2]::uuid)); end if;
  return not writing and can_view(a[2]::uuid);
end $$;
revoke execute on function public.photo_ok(text,boolean) from public, anon;
grant execute on function public.photo_ok(text,boolean) to authenticated;
grant usage on schema auth to authenticated, service_role, anon;
grant select, insert, update, delete on all tables in schema public to service_role;
revoke insert, update, delete, truncate on public.history from service_role;
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to service_role;
grant execute on function public.my_member_id(), public.my_org(), public.my_role(), public.my_locality(), public.has_location(uuid), public.in_my_scope(uuid), public.can_book(uuid), public.can_view(uuid),
  public.can_manage(uuid), public.member_org(uuid), public.member_role(uuid), public.member_in_my_locations(uuid), public.whoami(), public.accept_invite(text), public.create_invite(uuid),
  public.add_person(text,text,text,uuid[],uuid), public.update_person(uuid,text,text,text,boolean,uuid[],uuid) to authenticated;
revoke execute on function public.create_org(text,text,text) from authenticated;   -- one organisation on this server, already set up
notify pgrst, 'reload schema';
commit;
