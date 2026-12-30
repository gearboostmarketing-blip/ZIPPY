-- Checks who can see and change what. Rolls everything back. Run on a TEST copy only.
\set QUIET 1
\set ON_ERROR_STOP 1
begin;
create temp table t(k text primary key, v uuid); grant all on t to authenticated;
insert into t select 'org', id from orgs limit 1; insert into t select 'kurd', id from localities limit 1;
insert into t select 'loc1', min(id::text)::uuid from locations;
insert into localities(org_id,name,currency) select v,'Second locality','KES' from t where k='org'; insert into t select 'far', id from localities where name='Second locality';
insert into locations(org_id,name,locality_id) select (select v from t where k='org'),'Far center',v from t where k='far'; insert into t select 'farloc', id from locations where name='Far center';
insert into t select 'u'||n, gen_random_uuid() from generate_series(1,4) n; insert into auth.users(id,email) select v,k||'@x' from t where k like 'u_';
insert into members(org_id,user_id,name,role,locality_id) select (select v from t where k='org'),(select v from t where k=x.u),x.u,x.r,(select v from t where k=x.y) from (values('u1','admin',null),('u2','bookkeeper','kurd'),('u3','admin','far'),('u4','staff','kurd')) x(u,r,y);
insert into member_locations select id,(select v from t where k='loc1') from members where name='u4';
insert into records(id,org_id,location_id,kind,data) select 'far1',(select v from t where k='org'),v,'entry','{"type":"expense","amount":5,"currency":"USD","date":"2026-12-01"}' from t where k='farloc';
create function pg_temp.be(u text) returns void language sql as $$ select set_config('request.jwt.claim.sub',(select v::text from t where k=u),true), set_config('request.jwt.claims',json_build_object('sub',(select v from t where k=u))::text,true) $$;
create function pg_temp.ok(name text, want boolean, q text) returns text language plpgsql as $$ declare n int; good boolean; msg text:=''; begin
  begin execute q; get diagnostics n = row_count; good := n>0; exception when others then good := false; msg := sqlerrm; end;
  if good<>want then raise exception 'FAILED: % (%)', name, msg; end if; return 'pass: '||name; end $$;
grant execute on all functions in schema pg_temp to authenticated;
\o /dev/null
set local role authenticated; select pg_temp.be('u2');
\o
\t on
select pg_temp.ok('bookkeeper sees every line in the locality',true,'select 1 from records where location_id<>(select v from t where k=''farloc'')');
select pg_temp.ok('bookkeeper cannot see another locality',false,'select 1 from records where id=''far1''');
select pg_temp.ok('bookkeeper cannot see another locality''s location',false,'select 1 from locations where name=''Far center''');
select pg_temp.ok('bookkeeper adds an expense',true,'insert into records(id,org_id,location_id,kind,data) select ''n1'',(select v from t where k=''org''),v,''entry'',''{"type":"expense","amount":5,"currency":"USD","date":"2026-12-01","desc":"a"}'' from t where k=''loc1''');
select pg_temp.ok('bookkeeper adds a safe count',true,'insert into records(id,org_id,location_id,kind,data) select ''n2'',(select v from t where k=''org''),v,''count'',''{"iqd":1,"usd":2,"date":"2026-12-01"}'' from t where k=''loc1''');
select pg_temp.ok('bookkeeper edits a description',true,'update records set data=jsonb_set(data,''{desc}'',''"b"'') where id=''n1''');
select pg_temp.ok('bookkeeper cannot change an amount',false,'update records set data=jsonb_set(data,''{amount}'',''6'') where id=''n1''');
select pg_temp.ok('bookkeeper cannot change a type',false,'update records set data=jsonb_set(data,''{type}'',''"income"'') where id=''n1''');
select pg_temp.ok('bookkeeper cannot change a count',false,'update records set data=jsonb_set(data,''{usd}'',''9'') where id=''n2''');
select pg_temp.ok('bookkeeper cannot delete a line',false,'update records set deleted=true where id=''n1''');
select pg_temp.ok('bookkeeper cannot change an amount by saving over it',false,'insert into records(id,org_id,location_id,kind,data) select ''n1'',(select v from t where k=''org''),v,''entry'',''{"type":"expense","amount":7,"currency":"USD","date":"2026-12-01"}'' from t where k=''loc1'' on conflict(id) do update set data=excluded.data');
select pg_temp.ok('bookkeeper adds a location',true,'insert into locations(org_id,name,locality_id) select (select v from t where k=''org''),''New'',v from t where k=''kurd''');
select pg_temp.ok('bookkeeper cannot add a location elsewhere',false,'insert into locations(org_id,name,locality_id) select (select v from t where k=''org''),''New'',v from t where k=''far''');
select pg_temp.ok('bookkeeper adds staff',true,'select add_person(''A'',''staff'','''',array(select v from t where k=''loc1''))');
select pg_temp.ok('bookkeeper cannot make an admin',false,'select add_person(''A'',''admin'','''',''{}'')');
select pg_temp.ok('bookkeeper cannot promote themselves',false,'select update_person(my_member_id(),''A'',''admin'','''',true,''{}'')');
select pg_temp.ok('bookkeeper cannot write to the people table directly',false,'update members set role=''admin'' where user_id=auth.uid()');
\o /dev/null
select pg_temp.be('u1');
\o
select pg_temp.ok('admin changes an amount',true,'update records set data=jsonb_set(data,''{amount}'',''6'') where id=''n1''');
select pg_temp.ok('organisation admin sees every locality',true,'select 1 from records where id=''far1''');
select pg_temp.ok('organisation admin adds a locality',true,'insert into localities(org_id,name) select v,''Third'' from t where k=''org''');
\o /dev/null
select pg_temp.be('u3');
\o
select pg_temp.ok('locality admin sees their own lines',true,'select 1 from records where id=''far1''');
select pg_temp.ok('locality admin sees nobody else''s',false,'select 1 from records where id<>''far1''');
select pg_temp.ok('locality admin cannot add a locality',false,'insert into localities(org_id,name) select v,''X'' from t where k=''org''');
select pg_temp.ok('locality admin cannot give whole-organisation access',false,'select add_person(''A'',''staff'','''',array(select v from t where k=''loc1''),null)');
\o /dev/null
select pg_temp.be('u4');
\o
select pg_temp.ok('staff see no one else''s lines',false,'select 1 from records where kind=''entry'' and person_id is distinct from my_member_id()');
select pg_temp.ok('staff cannot add safe counts',false,'insert into records(id,org_id,location_id,kind,data) select ''n9'',(select v from t where k=''org''),v,''count'',''{}'' from t where k=''loc1''');
rollback;
