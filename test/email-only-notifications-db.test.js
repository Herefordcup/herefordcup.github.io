import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { draftFixture } from './fixtures/captain-draft.mjs';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';

const migration = new URL('../supabase/migrations/060_email_only_notifications.sql', import.meta.url);
const prefs = (channel = 'email', reminders = true, schedule = true, admin = true) => ({
  reminders_enabled: reminders, schedule_updates_enabled: schedule, new_member_admin_enabled: admin,
  draft_pick_channel: channel, draft_pick_email_enabled: channel === 'email',
});
async function field(t, through = 60) {
  const f = await draftFixture(through);
  t.after(() => f.db.close());
  return f;
}
const upgrade = async f => f.db.exec(await readFile(migration, 'utf8'));
const save = async (f, user, enabled, event = f.tournament) => (await f.as(user, `select public.save_email_notification_preferences(
  target_tournament_id=>$1,target_reminders_enabled=>false,target_schedule_updates_enabled=>true,
  target_new_member_admin_enabled=>false,target_draft_pick_email_enabled=>$2) as value`, [event,enabled]))[0].value;
const cachedSave = async (f, user, channel, consent, event = f.tournament) => (await f.as(user, `select public.save_notification_preferences(
  target_tournament_id=>$1,target_reminders_enabled=>true,target_schedule_updates_enabled=>false,
  target_new_member_admin_enabled=>true,target_draft_pick_channel=>$2,target_sms_consent=>$3) as value`, [event,channel,consent]))[0].value;
async function service(f, sql, args = []) {
  return f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    return (await tx.query(sql, args)).rows;
  });
}
const draftJob = async (f, user, key, status = 'expanded') => (await f.rows(`insert into public.notification_jobs(
  tournament_id,notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body,status)
  values($1,'draft_pick','captain_draft',$2,$2,$3,'Fixture pick','Fixture body',$4) returning id`,
[f.tournament,user,key,status]))[0].id;
const delivery = async (f, job, user, channel, status) => (await f.rows(`insert into public.notification_deliveries(
  job_id,recipient_user_id,channel,status) values($1,$2,$3,$4) returning id, dispatch_token`, [job,user,channel,status]))[0];
const addAuthPhoneColumns = f => f.db.exec('alter table auth.users add column phone text, add column phone_confirmed_at timestamptz');
const read = async (f, user, event = f.tournament) => (await f.as(user,
  'select public.get_notification_preferences($1) as value', [event]))[0].value;

test('an active member sees only email preferences, with draft email on by default', async t => {
  const f = await field(t);
  await addAuthPhoneColumns(f);
  const user = f.golfers[0];
  // Even a confirmed Auth destination must not be used or exposed by the member getter.
  await f.db.query("update auth.users set phone=$2,phone_confirmed_at=now() where id=$1", [user, ['+1','2025550100'].join('')]);
  assert.deepEqual(await read(f, user), prefs());
  await assert.rejects(read(f, f.pending), {code:'42501'});
  await assert.rejects(read(f, f.outsider), {code:'42501'});
  assert.deepEqual(await f.rows('select user_id from public.notification_preferences where tournament_id=$1', [f.tournament]), []);
});

test('059 choices map without new opt-ins, fabricated preference rows or lost consent evidence', async t => {
  const f = await field(t, 59);
  await addAuthPhoneColumns(f);
  await service(f, 'select public.configure_notification_sms_rollout(true,true,array[]::uuid[])');
  const choices = ['sms', 'both', 'off', 'email'];
  for (const [i, channel] of choices.entries()) {
    await f.db.query('update auth.users set phone=$2,phone_confirmed_at=now() where id=$1', [f.golfers[i], ['+1',`202555010${i}`].join('')]);
    assert.equal((await cachedSave(f, f.golfers[i], channel, true)).draft_pick_channel, channel);
  }
  const evidence = () => f.rows(`select to_jsonb(p)-'draft_pick_channel' as data from public.notification_preferences p order by user_id`);
  const before = await evidence();
  await upgrade(f);
  assert.deepEqual(await Promise.all(f.golfers.slice(0,5).map(user => read(f,user))), [
    ...['off','email','off','email'].map(channel => prefs(channel,true,false,true)), prefs(),
  ]);
  assert.deepEqual(await evidence(), before);
  for (const channel of ['sms','both']) {
    await assert.rejects(f.db.query('update public.notification_preferences set draft_pick_channel=$1', [channel]), {code:'23514'});
  }
});

test('both writers save only the caller’s email choices, with the original access boundary', async t => {
  const f = await field(t); // No phone columns in this fixture: neither writer requires a phone lookup.
  const [user, other] = f.golfers;
  assert.deepEqual(await save(f, user, false), prefs('off',false,true,false));
  assert.deepEqual(await read(f, user), prefs('off',false,true,false));
  assert.deepEqual(await cachedSave(f, user,'off',true), prefs('off',true,false,true));
  assert.deepEqual(await cachedSave(f, user,'email',null), prefs('email',true,false,true));
  for (const channel of ['both','sms','garbage',null]) {
    await assert.rejects(cachedSave(f, user, channel, true), /email.*off/i);
  }
  await assert.rejects(save(f, user, null), /email.*off/i);
  assert.deepEqual(await read(f, user), prefs('email',true,false,true));
  await f.db.query('delete from public.tournament_memberships where user_id=$1 and tournament_id=$2',[f.admin,f.tournament]);
  for (const actor of [f.pending,f.outsider,f.admin,'']) {
    await assert.rejects(save(f, actor, true), {code:'42501'});
    await assert.rejects(cachedSave(f, actor, 'off', false), {code:'42501'});
  }
  assert.deepEqual(await save(f, user, true), prefs('email',false,true,false));
  assert.deepEqual(await read(f, other), prefs());
  await assert.rejects(f.as(other,"update public.notification_preferences set draft_pick_channel='off'"), {code:'42501'});
  assert.deepEqual(await f.as(other,"update public.notification_preferences set reminders_enabled=true where user_id=$1 returning user_id",[user]), []);
  assert.deepEqual(await f.as(user,"update public.notification_preferences set reminders_enabled=true where user_id=$1 returning user_id",[user]), [{user_id:user}]);
  assert.deepEqual(await read(f,user),prefs('email',true,true,false));
  await assert.rejects(f.as(user,'select sms_consent_version from public.notification_preferences'), {code:'42501'});
  assert.equal((await f.rows('select count(*)::int as n from public.notification_preferences'))[0].n, 1);
});

test('temporary migration ownership does not confer write authority or strand the email RPC', async t => {
  const f = await field(t, 59);
  const existingRights = () => f.rows(`select p.oid::regprocedure::text as rpc,p.proowner,p.proacl::text
    from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('get_notification_preferences','save_notification_preferences',
    'expand_notification_jobs','claim_notification_deliveries','complete_notification_deliveries','pause_notification_sms_rollout',
    'claim_sms_notification_deliveries','authorize_sms_notification_delivery') order by rpc`);
  const before = await existingRights();
  await f.db.exec(`create role fixture_notification_installer nologin; grant postgres to fixture_notification_installer;
    set role fixture_notification_installer;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role`);
  try { await upgrade(f); } finally {
    await f.db.exec('alter default privileges in schema public revoke execute on functions from anon,authenticated,service_role; reset role');
  }
  assert.deepEqual(await existingRights(), before);
  const [rights] = await f.rows(`select n.proowner=old.proowner as native,
    has_function_privilege('authenticated',n.oid,'execute') as member,
    has_function_privilege('anon',n.oid,'execute') as anon,has_function_privilege('service_role',n.oid,'execute') as service
    from pg_proc n, pg_proc old where n.oid='public.save_email_notification_preferences(uuid,boolean,boolean,boolean,boolean)'::regprocedure
    and old.oid='public.save_notification_preferences(uuid,boolean,boolean,boolean,text,boolean)'::regprocedure`);
  assert.deepEqual(rights, {native:true,member:true,anon:false,service:false});
  await f.db.exec('drop role fixture_notification_installer');
  assert.deepEqual(await save(f, f.golfers[0], false), prefs('off',false,true,false));
});

test('native picks enqueue once; expansion emails only the still-active selected golfer who wants email', async t => {
  const f = await field(t);
  await addAuthPhoneColumns(f);
  const [blue,white,selected,disabled,departed] = f.golfers;
  const pool = [selected,disabled,departed];
  await f.as(f.organizer,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament,blue,white,pool]);
  await save(f, disabled, false);
  const pick = (cursor, golfer) => f.as(cursor === 2 ? white : blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,golfer,cursor]);
  for (const [i,user] of pool.entries()) await pick(i+1,user);
  await assert.rejects(pick(3,departed), /not open|changed/i);
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and user_id=$2', [f.tournament,departed]);
  await f.db.exec("delete from public.notification_jobs where notification_type<>'draft_pick'");
  const jobs = await f.rows(`select source_type,source_id,recipient_user_id,idempotency_key,status from public.notification_jobs order by recipient_user_id`);
  assert.deepEqual(jobs, [...pool].sort().map(id => ({source_type:'captain_draft',source_id:id,recipient_user_id:id,
    idempotency_key:`draft-pick:${f.tournament}:${id}`,status:'queued'})));
  for (let pass=0; pass<2; pass++) await service(f,'select public.expand_notification_jobs(20)');
  assert.deepEqual(await f.rows('select recipient_user_id,channel,status from public.notification_deliveries'),
    [{recipient_user_id:selected,channel:'email',status:'pending'}]);
  const claim = () => service(f,'select * from public.claim_notification_deliveries(20)');
  const [mail] = await claim();
  assert.equal(mail.recipient_user_id, selected);
  assert.equal(mail.subject,'You were drafted to Team Blue');
  await service(f,'select public.complete_notification_deliveries($1)', [JSON.stringify([{delivery_id:mail.delivery_id,status:'sent'}])]);
  assert.deepEqual(await claim(), []);
  assert.deepEqual(await f.rows('select id,status,attempt_count from public.notification_deliveries'),
    [{id:mail.delivery_id,status:'sent',attempt_count:1}]);
});

test('cutover from an enabled 059 worker freezes SMS evidence; cached dispatch and pause cannot enqueue a fallback', async t => {
  const f = await field(t, 59);
  await addAuthPhoneColumns(f);
  const [user, other] = f.golfers, confirmed = '2025-01-01T00:00:00Z';
  const phone = ['+1','2025550123'].join('');
  await service(f,'select public.configure_notification_sms_rollout(true,true,$1)', [[user]]);
  await f.db.query('update auth.users set phone=$2,phone_confirmed_at=$3 where id=$1', [user,phone,confirmed]);
  await cachedSave(f,user,'sms',true);
  const pending = await delivery(f,await draftJob(f,user,'never-claimed'),user,'sms','pending');
  const ambiguous = await delivery(f,await draftJob(f,user,'interrupted-attempt'),user,'sms','pending');
  await f.db.query("update public.notification_deliveries set attempt_count=1,last_error='Original worker evidence' where id=$1",[ambiguous.id]);
  const inFlight = await delivery(f,await draftJob(f,user,'already-authorized'),user,'sms','processing');
  await f.db.query("update public.notification_deliveries set claimed_at=now()-interval '1 hour',attempt_count=1 where id=$1", [inFlight.id]);
  const authSql = 'select public.authorize_sms_notification_delivery($1,$2,$3,$4) as allowed';
  assert.deepEqual(await service(f,authSql,[inFlight.id,inFlight.dispatch_token,phone,confirmed]), [{allowed:true}]);
  for (const status of ['sent','accepted','delivered','failed','unknown','suppressed']) {
    const {id} = await delivery(f,await draftJob(f,user,'historical-'+status),user,'sms',status);
    if (status === 'accepted' || status === 'delivered') {
      await f.db.query(`update public.notification_deliveries set provider_message_sid=$2,provider_status=$3,
        provider_status_updated_at=now(),delivered_at=case when $3='delivered' then now() end where id=$1`,[id,'fixture-'+status,status]);
    }
  }
  await f.db.query(`insert into private.notification_sms_suppressions(phone_e164,reason,provider_error_code)
    values($1,'Fixture STOP','21610')`, [['+1','2025550199'].join('')]);
  const evidence = async () => ({
    frozen: await f.rows('select * from public.notification_deliveries where id not in ($1,$2) order by id',[pending.id,ambiguous.id]),
    jobs: await f.rows('select * from public.notification_jobs order by id'),
    ledger: await f.rows('select * from private.notification_sms_dispatch_ledger order by delivery_id'),
    stop: await f.rows('select * from private.notification_sms_suppressions order by phone_e164'),
    identity: await f.rows('select phone,phone_confirmed_at from auth.users where id=$1',[user]),
  });
  const before = await evidence();
  await upgrade(f);
  assert.deepEqual(await f.rows('select sms_enabled,allow_all from private.notification_sms_rollout_config'), [{sms_enabled:false,allow_all:false}]);
  assert.deepEqual(await f.rows('select status,attempt_count from public.notification_deliveries where id=$1',[pending.id]), [{status:'suppressed',attempt_count:0}]);
  assert.deepEqual(await f.rows('select status,attempt_count,last_error from public.notification_deliveries where id=$1',[ambiguous.id]),
    [{status:'unknown',attempt_count:1,last_error:'Original worker evidence'}]);
  assert.deepEqual(await evidence(), before, 'no messages are created and processing is not evidence that a send failed');

  // Both branches of the cached Edge, including authorization of a claim made before this migration.
  for (let pass=0; pass<2; pass++) {
    await service(f,'select public.pause_notification_sms_rollout()');
    assert.deepEqual(await service(f,'select * from public.claim_sms_notification_deliveries(20)'), []);
    assert.deepEqual(await service(f,authSql,[inFlight.id,inFlight.dispatch_token,null,null]), [{allowed:false}]);
    assert.deepEqual(await service(f,authSql,[inFlight.id,inFlight.dispatch_token,phone,confirmed]), [{allowed:false}]);
  }
  await assert.rejects(service(f,'select public.configure_notification_sms_rollout(true,true,array[]::uuid[])'));
  await assert.rejects(f.db.exec('update private.notification_sms_rollout_config set sms_enabled=true'), {code:'23514'});
  await assert.rejects(service(f,'select public.complete_sms_notification_deliveries($1)',[JSON.stringify([{delivery_id:inFlight.id,status:'failed'}])]));
  await assert.rejects(service(f,"select public.record_sms_delivery_status($1,'fixture-sid','undelivered','21610')",[inFlight.id]));
  await assert.rejects(f.as(user,'select public.pause_notification_sms_rollout()'), {code:'42501'});
  await assert.rejects(f.as(user,'select * from private.notification_sms_dispatch_ledger'), {code:'42501'});
  assert.deepEqual(await evidence(), before, 'stale RPCs cannot reinterpret consent or create a fallback');
  const newJob = await draftJob(f,other,'new-outbox');
  for (const status of ['pending','processing','accepted']) await assert.rejects(delivery(f,newJob,other,'sms',status), {code:'23514'});
  await assert.rejects(f.db.query("update public.notification_deliveries set status='pending' where id=$1",[inFlight.id]), {code:'23514'});
});

test('059 queued picks and email fallbacks cannot turn an old text-only choice or Off into a draft email', async t => {
  const f = await field(t,59);
  await f.db.exec('delete from public.notification_jobs');
  const [sms,off,wants,other] = f.golfers;
  await f.db.query(`insert into public.notification_preferences(tournament_id,user_id,draft_pick_channel)
    values($1,$2,'sms'),($1,$3,'off'),($1,$4,'both')`, [f.tournament,sms,off,wants]);
  const queued = await draftJob(f,sms,'unexpanded','queued');
  const expected = [];
  for (const [name,target,recipient,status,after] of [
    ['fallback',sms,sms,'pending','suppressed'], ['explicit-off',off,off,'pending','suppressed'],
    ['wrong-member',wants,other,'pending','suppressed'], ['left',f.outsider,f.outsider,'pending','suppressed'],
    ['already-claimed',off,off,'processing','unknown'], ['both',wants,wants,'pending','pending'], ['sent',sms,sms,'sent','sent'],
  ]) {
    const {id} = await delivery(f,await draftJob(f,target,name),recipient,'email',status);
    if (status==='processing') await f.db.query("update public.notification_deliveries set attempt_count=1,claimed_at=now()-interval '1 hour' where id=$1",[id]);
    expected.push({id,status:after});
  }
  await upgrade(f);
  assert.deepEqual(await f.rows('select id,status from public.notification_deliveries order by id'), expected.sort((a,b)=>a.id.localeCompare(b.id)));
  assert.deepEqual(await f.rows('select status from public.notification_jobs where id=$1',[queued]), [{status:'cancelled'}]);
  // Re-enabling is a future choice, not a request to replay a missed pick or retry an ambiguous send.
  await save(f,sms,true); await save(f,off,true);
  const claimed = await service(f,'select * from public.claim_notification_deliveries(20)');
  assert.deepEqual(claimed.map(r=>r.recipient_user_id), [wants]);
  assert.deepEqual(await service(f,'select * from public.claim_notification_deliveries(20)'), []);
});

test('an opt-out or membership change between expansion and email handoff cannot leak a queued pick', async t => {
  const f = await field(t);
  await f.db.exec('delete from public.notification_jobs');
  const [optOut,departed,wants] = f.golfers;
  for (const user of [optOut,departed,wants]) await draftJob(f,user,`pick-${user}`,'queued');
  await service(f,'select public.expand_notification_jobs(20)');
  assert.equal((await f.rows('select count(*)::int as n from public.notification_deliveries'))[0].n,3);
  await cachedSave(f,optOut,'off',true);
  await save(f,optOut,true);
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and user_id=$2',[f.tournament,departed]);
  const claimed = await service(f,'select * from public.claim_notification_deliveries(20)');
  assert.deepEqual(claimed.map(r=>r.recipient_user_id), [wants]);
  await f.member(departed);
  assert.deepEqual(await service(f,'select * from public.claim_notification_deliveries(20)'), []);
});

test('email acknowledgements never touch archived SMS and a late success records, rather than retries, in-flight mail', async t => {
  const f = await field(t,59);
  await f.db.exec('delete from public.notification_jobs');
  const [user] = f.golfers;
  const job = await draftJob(f,user,'in-flight');
  const sms = await delivery(f,job,user,'sms','processing');
  const mail = await delivery(f,job,user,'email','processing');
  await f.db.query('update public.notification_deliveries set attempt_count=1,claimed_at=now() where job_id=$1',[job]);
  const frozen = () => f.rows('select * from public.notification_deliveries where id=$1',[sms.id]);
  const before = await frozen();
  await upgrade(f);
  await save(f,user,false);
  const ack = results => service(f,'select public.complete_notification_deliveries($1)',[JSON.stringify(results)]);
  await ack([{delivery_id:sms.id,status:'failed'},{delivery_id:mail.id,status:'failed'}]);
  assert.deepEqual(await service(f,'select * from public.claim_notification_deliveries(20)'), []);
  // The earlier Gmail handoff was already outside PostgreSQL. Only an explicit positive receipt is final.
  await ack([{delivery_id:mail.id,status:'sent'}]);
  const finalMail = () => f.rows('select status,sent_at,attempt_count from public.notification_deliveries where id=$1',[mail.id]);
  const [sent] = await finalMail();
  assert.equal(sent.status,'sent'); assert.ok(sent.sent_at); assert.equal(sent.attempt_count,1);
  await ack([{delivery_id:mail.id,status:'sent'}]);
  assert.deepEqual(await finalMail(),[sent]);
  assert.deepEqual(await frozen(),before);
});

test('reminders, changes, cancellations and approval requests keep their own same-edition email audiences', async t => {
  const f = await field(t);
  const [{id:event}] = await f.rows(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values('Fixture email cup','fixture-email-cup',2098,'open',$1) returning id`,[f.admin]);
  // The global administrator is only a player in this edition, not an approval recipient.
  const [remindersOnly,schedulesOnly] = f.golfers;
  await f.member(f.admin,{event}); await f.member(f.organizer,{event,role:'admin'});
  await f.member(remindersOnly,{event}); await f.member(schedulesOnly,{event,role:'admin'});
  await cachedSave(f,remindersOnly,'off',false,event); // reminders on, schedule off
  await save(f,schedulesOnly,false,event);             // reminders off, schedule on, approvals off
  await f.db.query('delete from public.tournament_memberships where tournament_id=$1 and user_id=$2',[event,f.pending]);
  await f.db.exec('delete from public.notification_jobs');
  const [{id:activity}] = await f.rows(`insert into public.tournament_events(tournament_id,title,starts_at)
    values($1,'Fixture dinner',now()+interval '10 hours') returning id`,[event]);
  assert.deepEqual(await f.rows(`select j.scheduled_for=e.starts_at-interval '12 hours' as on_time from public.notification_jobs j
    join public.tournament_events e on e.id=j.source_id where j.source_id=$1 and j.notification_type='reminder'`,[activity]), [{on_time:true}]);
  await service(f,'select public.expand_notification_jobs(20)');
  await f.db.query("update public.tournament_events set title='Fixture dinner update' where id=$1",[activity]);
  await f.db.query("update public.tournament_events set status='cancelled' where id=$1",[activity]);
  await f.member(f.pending,{event,status:'pending'});
  await service(f,'select public.expand_notification_jobs(20)');
  const audiences = await f.rows(`select j.notification_type as kind,d.channel,array_agg(d.recipient_user_id order by d.recipient_user_id) as ids
    from public.notification_jobs j join public.notification_deliveries d on d.job_id=j.id group by j.notification_type,d.channel order by kind`);
  const expected = (kind, ...users) => ({kind,channel:'email',ids:users.sort()});
  assert.deepEqual(audiences,[expected('cancellation',f.admin,f.organizer,schedulesOnly), expected('new_member',f.organizer),
    expected('reminder',f.admin,f.organizer,remindersOnly), expected('schedule_change',f.admin,f.organizer,schedulesOnly)]);
  await assert.rejects(f.as(f.organizer,'select * from public.claim_notification_deliveries(20)'), {code:'42501'});
  await assert.rejects(f.as(f.organizer,'select * from public.notification_deliveries'), {code:'42501'});
});

test('ordinary mail retains bounded claims, leases, backoff and the five-attempt ceiling', async t => {
  const f = await field(t);
  await f.db.exec('delete from public.notification_jobs');
  const [{id:job}] = await f.rows(`insert into public.notification_jobs(tournament_id,notification_type,source_type,source_id,
    idempotency_key,subject,body,status) values($1,'reminder','event',$1,'retry-fixture','Reminder','Body','expanded') returning id`,[f.tournament]);
  const user = f.golfers[0], mail = await delivery(f,job,user,'email','pending');
  const claim = () => service(f,'select * from public.claim_notification_deliveries(1)');
  const fail = () => service(f,'select public.complete_notification_deliveries($1)',[JSON.stringify([{delivery_id:mail.id,status:'failed',error:'Old worker: provider refused fixture@example.invalid'}])]);
  await assert.rejects(service(f,'select * from public.claim_notification_deliveries(51)'), /limit/i);
  let newer;
  for (let attempt=1; attempt<=5; attempt++) {
    assert.deepEqual((await claim()).map(r=>r.delivery_id), [mail.id]);
    if (attempt===1) {
      assert.deepEqual(await claim(),[]);
      await f.db.query("update public.notification_deliveries set claimed_at=now()-interval '16 minutes' where id=$1",[mail.id]);
      newer = await delivery(f,job,f.golfers[1],'email','pending');
      continue;
    }
    if (attempt===2) {
      assert.deepEqual((await claim()).map(r=>r.delivery_id), [newer.id]);
      await service(f,'select public.complete_notification_deliveries($1)',[JSON.stringify([{delivery_id:newer.id,status:'sent'}])]);
    }
    if (attempt===5) {
      assert.deepEqual(await claim(),[]);
      assert.deepEqual(await f.rows('select status from public.notification_deliveries where id=$1',[mail.id]), [{status:'processing'}]);
    }
    await fail();
    assert.deepEqual(await f.rows('select last_error from public.notification_deliveries where id=$1',[mail.id]),[{last_error:'Email delivery failed'}],
      'cached workers must not persist addresses inside provider error messages');
    const [row] = await f.rows('select status,attempt_count,next_attempt_at>clock_timestamp() as delayed from public.notification_deliveries where id=$1',[mail.id]);
    assert.deepEqual(row,{status:attempt===5?'failed':'pending',attempt_count:attempt,delayed:true});
    assert.deepEqual(await claim(),[]);
    await f.db.query("update public.notification_deliveries set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",[mail.id]);
  }
  assert.deepEqual(await claim(),[]);
  const expired = await delivery(f,job,f.golfers[2],'email','processing');
  await f.db.query("update public.notification_deliveries set claimed_at=now()-interval '16 minutes',attempt_count=5 where id=$1",[expired.id]);
  assert.deepEqual(await claim(),[]);
  assert.deepEqual(await f.rows('select status from public.notification_deliveries where id=$1',[expired.id]), [{status:'unknown'}]);
});

test('populated 059 upgrade and replay retain actual scores, correction audit, native picks and unrelated mail', async t => {
  const f = await createMixedEntryFixture({throughMigration:58});
  t.after(() => f.db.close());
  const {db,tournament,admin,blue,white,bluePartner,whitePartner} = f;
  const match = await f.plan({backMode:'individual_scores',outcomeFormat:'singles'});
  const round = await f.openRound(blue,match.id);
  await f.saveScores(blue,round,[{hole_number:1,gross_score:4}]);
  await f.as(admin,"select public.correct_hole_score($1,1,'Synthetic score correction',3)",[round]);
  await db.query('update public.tournament_memberships set team=null where tournament_id=$1 and user_id=any($2)',[tournament,[bluePartner,whitePartner]]);
  await f.as(admin,"select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')",[tournament,blue,white,[bluePartner,whitePartner]]);
  await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[tournament,bluePartner]);
  await db.exec(await readFile(new URL('059_draft_pick_notification_channels.sql',migration),'utf8'));
  const snapshot = async () => {
    const state = {};
    for (const table of ['matches','rounds','scores','score_correction_audit','captain_draft_entries','notification_jobs','notification_deliveries']) {
      state[table] = (await db.query(`select to_jsonb(r) as data from public.${table} r order by to_jsonb(r)`)).rows.map(r=>r.data);
    }
    return state;
  };
  const before = await snapshot();
  assert.ok(before.matches.some(m=>m.id===match.id)); assert.ok(before.scores.some(s=>s.round_id===round && s.gross_score===3));
  assert.ok(before.score_correction_audit.some(a=>a.round_id===round)); assert.ok(before.notification_jobs.length);
  assert.ok(before.captain_draft_entries.some(e=>e.user_id===bluePartner && e.pick_no===1));
  assert.equal(before.notification_jobs.some(j=>j.notification_type==='draft_pick'),false);
  for (let pass=0; pass<2; pass++) { await upgrade(f); assert.deepEqual(await snapshot(),before); }
});
