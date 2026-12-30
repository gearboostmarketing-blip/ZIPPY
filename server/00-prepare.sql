-- Runs once on the empty database: the roles each part signs in with, each with only what it needs.
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname='zippy_api') then create role zippy_api login noinherit; end if;
  if not exists (select 1 from pg_roles where rolname='supabase_auth_admin') then create role supabase_auth_admin login createrole; end if;
end $$;
alter role service_role bypassrls;
grant anon, authenticated, service_role to zippy_api;
create schema if not exists extensions; create extension if not exists pgcrypto schema extensions;
create schema if not exists auth authorization supabase_auth_admin;
alter role supabase_auth_admin set search_path = auth;
grant usage on schema extensions, public to anon, authenticated, service_role;
do $$ begin execute format('alter database %I set search_path = public, extensions', current_database()); execute format('grant create on database %I to supabase_auth_admin', current_database()); end $$;
-- supabase/setup.sql writes its photo rules here. Photos are really kept as files; app/server.mjs checks the same rules through 03-photos.sql.
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean);
create table if not exists storage.objects (bucket_id text, name text);
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name,'/'))[1:array_length(string_to_array(name,'/'),1)-1] $$;
