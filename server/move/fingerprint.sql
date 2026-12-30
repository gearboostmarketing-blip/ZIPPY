-- One line per thing that must be identical before and after the move. Read-only.
set timezone='UTC';
select line from (
 select 'rows|orgs|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by id)),'-') line from public.orgs t
 union all select 'rows|locations|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by id)),'-') from public.locations t
 union all select 'rows|members|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by id)),'-') from public.members t
 union all select 'rows|member_locations|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by member_id,location_id)),'-') from public.member_locations t
 union all select 'rows|invites|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by token collate "C")),'-') from public.invites t
 -- Settings rows are compared by content: an open app may save the same settings again, which only moves their time.
 union all select 'rows|records|'||count(*)||'|'||coalesce(md5(string_agg(case when kind='meta' then concat_ws('|',id,org_id,location_id,deleted,data::text) else t::text end,E'\n' order by id collate "C")),'-') from public.records t
 union all select 'rows|zoho_reports|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by location_id,month collate "C",grp collate "C")),'-') from public.zoho_reports t
 union all select 'rows|zoho_links|'||count(*)||'|'||coalesce(md5(string_agg(t::text,E'\n' order by entry_id collate "C")),'-') from public.zoho_links t
 union all select 'rows|logins|'||count(*)||'|'||coalesce(md5(string_agg(concat_ws('|',id,email,encrypted_password),E'\n' order by id)),'-') from auth.users
 union all select 'photos|used by lines|'||count(*)||'|'||coalesce(md5(string_agg(data->>'photoPath',E'\n' order by id collate "C")),'-') from public.records where coalesce(data->>'photoPath','')<>''
 union all select 'money|'||l.name||'|'||coalesce(left(r.data->>'date',7),'no date')||'|'||coalesce(r.data->>'type','?')||'|'||coalesce(r.data->>'currency','?')||'|'||count(*)||' lines|'||sum((r.data->>'amount')::numeric)
   from public.records r join public.locations l on l.id=r.location_id where r.kind='entry' and not r.deleted
   group by l.name,left(r.data->>'date',7),r.data->>'type',r.data->>'currency'
 union all select 'safe count|'||l.name||'|'||(r.data->>'date')||'|IQD '||coalesce(r.data->>'iqd','')||'|USD '||coalesce(r.data->>'usd','')||'|'||r.id
   from public.records r join public.locations l on l.id=r.location_id where r.kind='count' and not r.deleted
) x order by line collate "C";
