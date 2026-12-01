import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { draftFixture } from './fixtures/captain-draft.mjs';

const migration059 = new URL('../supabase/migrations/059_draft_pick_notification_channels.sql', import.meta.url);

async function openedDraft(t) {
  const f = await draftFixture(59);
  t.after(() => f.db.close());
  const [blue, white, ...pool] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [
    f.tournament, blue, white, pool,
  ]);
  await f.db.exec("delete from public.notification_jobs where notification_type<>'draft_pick'");
  return { f, blue, white, pool };
}

async function addAuthPhones(f) {
  await f.db.exec('alter table auth.users add column phone text, add column phone_confirmed_at timestamptz');
}

async function asService(f, sql, args = []) {
  return f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    return (await tx.query(sql, args)).rows;
  });
}

async function configureSmsRollout(f, users, { enabled=true, allowAll=false } = {}) {
  await asService(f,'select public.configure_notification_sms_rollout($1,$2,$3::uuid[])',[
    enabled,allowAll,users,
  ]);
}

async function setPhone(f, user, phone, confirmedAt) {
  await f.db.query('update auth.users set phone=$2,phone_confirmed_at=$3 where id=$1', [user,phone,confirmedAt]);
}

async function saveSms(f, user, tournament = f.tournament, channel = 'sms', consent = true) {
  return f.as(user,'select public.save_notification_preferences($1,true,true,true,$2,$3) as value',[
    tournament,channel,consent,
  ]);
}

async function addDraftDelivery(f, { tournament=f.tournament, user, key, status='pending', jobCreatedAt=null }) {
  const [{id:job}] = (await f.db.query(`insert into public.notification_jobs(
    tournament_id,notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body,status,created_at)
    values($1,'draft_pick','captain_draft',$2,$2,$3,'Drafted','Body','expanded',coalesce($4::timestamptz,clock_timestamp())) returning id`,
  [tournament,user,key,jobCreatedAt])).rows;
  return (await f.db.query(`insert into public.notification_deliveries(job_id,recipient_user_id,channel,status)
    values($1,$2,'sms',$3) returning id,dispatch_token`,[job,user,status])).rows[0];
}

async function authorizeDelivery(f, delivery, phone, confirmedAt) {
  const [result]=await asService(f,
    'select public.authorize_sms_notification_delivery($1,$2,$3,$4) as allowed',
    [delivery.id,delivery.dispatch_token,phone,confirmedAt]);
  assert.equal(result.allowed,true);
}

async function addIdentity(f, name) {
  const id=randomUUID();
  await f.db.query('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)',[
    id,`${id}@local.test`,JSON.stringify({full_name:name}),
  ]);
  return id;
}

test('a pre-existing draft idempotency conflict rolls back the pick', async t => {
  const { f, blue, pool } = await openedDraft(t);
  await f.db.query(`insert into public.notification_jobs(
    tournament_id,notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body)
    values($1,'draft_pick','captain_draft',$2,$2,$3,'Existing','Existing')`,
  [f.tournament,pool[0],`draft-pick:${f.tournament}:${pool[0]}`]);

  await assert.rejects(
    f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,pool[0]]),
    /duplicate|unique|idempotency/i,
  );
  const [state] = await f.rows(`select e.side,e.pick_no,m.team,d.version from public.captain_draft_entries e
    join public.tournament_memberships m using(tournament_id,user_id)
    join public.captain_drafts d using(tournament_id)
    where e.tournament_id=$1 and e.user_id=$2`,[f.tournament,pool[0]]);
  assert.deepEqual(state,{side:null,pick_no:null,team:null,version:1});
});

test('consent binds to the exact confirmed phone version and email or off clears every consent field', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const user=f.golfers[2];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,'+15550001111','2026-01-01T00:00:00Z');
  await saveSms(f,user);
  assert.equal((await f.rows(`select sms_consent_phone_confirmed_at='2026-01-01T00:00:00Z'::timestamptz as bound
    from public.notification_preferences where tournament_id=$1 and user_id=$2`,[f.tournament,user]))[0].bound,true);

  await setPhone(f,user,'+15550002222','2026-02-01T00:00:00Z');
  const [read] = await f.as(user,'select public.get_notification_preferences($1) as value',[f.tournament]);
  assert.equal(read.value.phone_verified,true);
  assert.equal(read.value.sms_consent_granted,false);

  await saveSms(f,user,f.tournament,'email',true);
  assert.deepEqual((await f.rows(`select sms_consent_granted_at,sms_consent_version,sms_consent_phone_confirmed_at
    from public.notification_preferences where tournament_id=$1 and user_id=$2`,[f.tournament,user]))[0],{
    sms_consent_granted_at:null,sms_consent_version:null,sms_consent_phone_confirmed_at:null,
  });
});

test('turning SMS off after expansion suppresses pending delivery before claim and authorization', async t => {
  const { f, blue, pool }=await openedDraft(t);
  const user=pool[0];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,'+15550001111','2026-01-01T00:00:00Z');
  await saveSms(f,user);
  await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,user]);
  await asService(f,'select public.expand_notification_jobs(20)');
  const [pending]=await f.rows("select id,dispatch_token from public.notification_deliveries where recipient_user_id=$1 and channel='sms'",[user]);
  assert.ok(pending);

  await saveSms(f,user,f.tournament,'off',false);
  assert.deepEqual(await asService(f,'select * from public.claim_sms_notification_deliveries(20)'),[]);
  assert.equal((await f.rows('select status from public.notification_deliveries where id=$1',[pending.id]))[0].status,'suppressed');
  assert.equal((await asService(f,
    'select public.authorize_sms_notification_delivery($1,$2,$3,$4) as allowed',
    [pending.id,pending.dispatch_token,'+15550001111','2026-01-01T00:00:00Z']))[0].allowed,false);
});

test('database rollout defaults disabled, hides the roster, and rejects users outside the configured scope', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const [allowed,outside]=f.golfers.slice(2,4);
  await addAuthPhones(f);
  await setPhone(f,allowed,'+15550001111','2026-01-01T00:00:00Z');
  await setPhone(f,outside,'+15550002222','2026-01-01T00:00:00Z');

  const [before]=await f.as(allowed,'select public.get_notification_preferences($1) as value',[f.tournament]);
  assert.equal(before.value.sms_rollout_available,false);
  assert.equal(Object.keys(before.value).some(key=>key==='allow_all'||key.includes('user_ids')),false);
  await assert.rejects(saveSms(f,allowed),/rollout|available/i);

  await configureSmsRollout(f,[allowed]);
  assert.equal((await f.as(allowed,'select public.get_notification_preferences($1) as value',[f.tournament]))[0].value.sms_rollout_available,true);
  assert.equal((await f.as(outside,'select public.get_notification_preferences($1) as value',[f.tournament]))[0].value.sms_rollout_available,false);
  await saveSms(f,allowed);
  await assert.rejects(saveSms(f,outside),/rollout|available/i);

  await configureSmsRollout(f,[],{allowAll:true});
  await saveSms(f,outside);
});

test('phone change after expansion invalidates and suppresses the old SMS delivery at claim', async t => {
  const { f, blue, pool }=await openedDraft(t);
  const user=pool[0];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,['+1','5550001111'].join(''),'2026-01-01T00:00:00Z');
  await saveSms(f,user);
  await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,user]);
  await asService(f,'select public.expand_notification_jobs(20)');
  await setPhone(f,user,['+1','5550002222'].join(''),'2026-02-01T00:00:00Z');

  assert.deepEqual(await asService(f,'select * from public.claim_sms_notification_deliveries(20)'),[]);
  assert.deepEqual(await f.rows(`select channel,status from public.notification_deliveries
    where recipient_user_id=$1 order by channel`,[user]),[
    {channel:'email',status:'pending'},{channel:'sms',status:'suppressed'},
  ]);
});

test('SMS-only jobs fall back to email when phone authorization is invalid before expansion', async t => {
  const { f, blue, pool }=await openedDraft(t);
  const user=pool[0];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,['+1','5550001111'].join(''),'2026-01-01T00:00:00Z');
  await saveSms(f,user);
  await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,user]);
  await setPhone(f,user,['+1','5550002222'].join(''),'2026-02-01T00:00:00Z');

  await asService(f,'select public.expand_notification_jobs(20)');
  assert.deepEqual(await f.rows(`select channel,status from public.notification_deliveries
    where recipient_user_id=$1 order by channel`,[user]),[{channel:'email',status:'pending'}]);
  assert.equal((await f.rows("select status from public.notification_jobs where recipient_user_id=$1 and notification_type='draft_pick'",[user]))[0].status,'expanded');
});

test('SMS-only jobs fall back to email when database rollout is disabled before expansion', async t => {
  const { f, blue, pool }=await openedDraft(t);
  const user=pool[0];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,['+1','5550001111'].join(''),'2026-01-01T00:00:00Z');
  await saveSms(f,user);
  await f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,user]);
  await configureSmsRollout(f,[],{enabled:false});

  await asService(f,'select public.expand_notification_jobs(20)');
  assert.deepEqual(await f.rows(`select channel,status from public.notification_deliveries
    where recipient_user_id=$1 order by channel`,[user]),[{channel:'email',status:'pending'}]);
});

test('rollout disable and emergency pause convert pending SMS to one email fallback', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const [configuredUser,pausedUser]=f.golfers.slice(2,4);
  await addAuthPhones(f);
  await configureSmsRollout(f,[configuredUser,pausedUser]);
  for(const [index,user] of [configuredUser,pausedUser].entries()){
    await setPhone(f,user,['+1',`555000111${index}`].join(''),'2026-01-01T00:00:00Z');
    await saveSms(f,user);
  }
  const configured=await addDraftDelivery(f,{user:configuredUser,key:'disable-fallback'});
  await configureSmsRollout(f,[],{enabled:false});
  assert.deepEqual(await f.rows('select channel,status from public.notification_deliveries where job_id=(select job_id from public.notification_deliveries where id=$1) order by channel',[configured.id]),[
    {channel:'email',status:'pending'},{channel:'sms',status:'suppressed'},
  ]);

  await configureSmsRollout(f,[pausedUser]);
  await saveSms(f,pausedUser);
  const paused=await addDraftDelivery(f,{user:pausedUser,key:'pause-fallback'});
  await assert.rejects(f.as(pausedUser,'select public.pause_notification_sms_rollout()'),/permission|service role/i);
  await asService(f,'select public.pause_notification_sms_rollout()');
  await asService(f,'select public.pause_notification_sms_rollout()');
  assert.deepEqual(await f.rows('select channel,status from public.notification_deliveries where job_id=(select job_id from public.notification_deliveries where id=$1) order by channel',[paused.id]),[
    {channel:'email',status:'pending'},{channel:'sms',status:'suppressed'},
  ]);
  assert.equal((await f.as(pausedUser,'select public.get_notification_preferences($1) as value',[f.tournament]))[0].value.sms_rollout_available,false);
});

test('provider STOP is durable across tournaments and suppresses every pending SMS for the dispatched phone', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const user=f.golfers[2];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,'+15550001111','2026-01-01T00:00:00Z');
  const [{id:otherTournament}] = (await f.db.query(`insert into public.tournaments(name,slug,edition_year,status,created_by)
    values('Other Cup','other-cup-stop-test',2028,'setup',$1) returning id`,[f.admin])).rows;
  await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,role,status)
    values($1,$2,'player','active') on conflict(tournament_id,user_id) do update set status='active'`,[otherTournament,user]);
  await saveSms(f,user);
  await saveSms(f,user,otherTournament);
  const first=await addDraftDelivery(f,{user,key:'stop-cross-1',status:'processing'});
  const second=await addDraftDelivery(f,{tournament:otherTournament,user,key:'stop-cross-2'});
  await authorizeDelivery(f,first,'+15550001111','2026-01-01T00:00:00Z');

  await asService(f,'select public.complete_sms_notification_deliveries($1)',[JSON.stringify([{
    delivery_id:first.id,status:'failed',error_code:'21610',error:'Recipient opted out',
  }])]);
  assert.deepEqual((await f.rows(`select draft_pick_channel from public.notification_preferences
    where user_id=$1 order by tournament_id`,[user])).map(row=>row.draft_pick_channel),['off','off']);
  const deliveryStates=await f.rows('select id,status from public.notification_deliveries where id in ($1,$2)',[first.id,second.id]);
  assert.deepEqual(deliveryStates.map(row=>row.status).sort(),['suppressed','suppressed']);
  assert.equal((await f.rows(`select count(*)::int as count from private.notification_sms_suppressions
    where phone_e164='+15550001111' and cleared_at is null`))[0].count,1);
  await assert.rejects(saveSms(f,user),/suppressed|START/i);
});

test('delayed 21610 suppresses the dispatched phone after a phone change and blocks same-phone cross-user reuse', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const [original,reuser]=f.golfers.slice(2,4);
  const oldPhone='+15550001111',newPhone='+15550002222';
  await addAuthPhones(f);
  await configureSmsRollout(f,[original,reuser]);
  await setPhone(f,original,oldPhone,'2026-01-01T00:00:00Z');
  await saveSms(f,original);
  const sent=await addDraftDelivery(f,{user:original,key:'delayed-stop',status:'processing'});
  await authorizeDelivery(f,sent,oldPhone,'2026-01-01T00:00:00Z');

  await setPhone(f,original,newPhone,'2026-02-01T00:00:00Z');
  await saveSms(f,original);
  const [reauthorized]=await asService(f,
    'select public.authorize_sms_notification_delivery($1,$2,$3,$4) as allowed',
    [sent.id,sent.dispatch_token,newPhone,'2026-02-01T00:00:00Z']);
  assert.equal(reauthorized.allowed,false);
  assert.equal((await f.rows(`select phone_e164 from private.notification_sms_dispatch_ledger
    where delivery_id=$1`,[sent.id]))[0].phone_e164,oldPhone);
  await setPhone(f,reuser,oldPhone,'2026-03-01T00:00:00Z');
  await saveSms(f,reuser);
  const reuserPending=await addDraftDelivery(f,{user:reuser,key:'cross-user-pending'});

  await asService(f,'select public.record_sms_delivery_status($1,$2,$3,$4)',[
    sent.id,'SM0123456789abcdef0123456789abcdef','undelivered','21610',
  ]);
  assert.equal((await f.rows(`select draft_pick_channel from public.notification_preferences
    where tournament_id=$1 and user_id=$2`,[f.tournament,original]))[0].draft_pick_channel,'sms');
  assert.equal((await f.rows(`select draft_pick_channel from public.notification_preferences
    where tournament_id=$1 and user_id=$2`,[f.tournament,reuser]))[0].draft_pick_channel,'off');
  assert.equal((await f.rows('select status from public.notification_deliveries where id=$1',[reuserPending.id]))[0].status,'suppressed');

  await setPhone(f,reuser,oldPhone,'2026-04-01T00:00:00Z');
  await assert.rejects(saveSms(f,reuser),/suppressed|START/i);
  await asService(f,'select public.clear_sms_suppression_after_provider_start($1)',[oldPhone]);
  await assert.rejects(saveSms(f,reuser,f.tournament,'sms',false),/consent/i);
  await saveSms(f,reuser);
});

test('dispatch ledger survives delivery, job, tournament, and profile deletion for delayed 21610', async t => {
  for(const deletion of ['delivery','job','tournament','profile']){
    await t.test(deletion,async t=>{
      const f=await draftFixture(59); t.after(()=>f.db.close());
      await addAuthPhones(f);
      const target=await addIdentity(f,`Lifecycle ${deletion}`);
      const reuser=await addIdentity(f,`Reuse ${deletion}`);
      await f.member(reuser,{status:'active'});
      await configureSmsRollout(f,[target,reuser]);
      const [{id:tournament}]=(await f.db.query(`insert into public.tournaments(name,slug,edition_year,status,created_by)
        values($1,$2,2029,'setup',$3) returning id`,[`Lifecycle ${deletion}`,`lifecycle-${deletion}-${randomUUID()}`,f.admin])).rows;
      await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,status,role)
        values($1,$2,'active','player'),($1,$3,'active','player')
        on conflict(tournament_id,user_id) do update set status='active'`,[tournament,target,reuser]);
      const dispatchedPhone=['+1','5550041000'].join('');
      await setPhone(f,target,dispatchedPhone,'2026-01-01T00:00:00Z');
      await saveSms(f,target,tournament);
      const delivery=await addDraftDelivery(f,{tournament,user:target,key:`lifecycle-${deletion}`,status:'processing'});
      await authorizeDelivery(f,delivery,dispatchedPhone,'2026-01-01T00:00:00Z');
      const [{job_id:job}]=await f.rows('select job_id from public.notification_deliveries where id=$1',[delivery.id]);

      if(deletion==='delivery')await f.db.query('delete from public.notification_deliveries where id=$1',[delivery.id]);
      if(deletion==='job')await f.db.query('delete from public.notification_jobs where id=$1',[job]);
      if(deletion==='tournament')await f.db.query('delete from public.tournaments where id=$1',[tournament]);
      if(deletion==='profile')await f.db.query('delete from public.profiles where id=$1',[target]);
      assert.equal((await f.rows('select count(*)::int as count from private.notification_sms_dispatch_ledger where delivery_id=$1',[delivery.id]))[0].count,1);

      await asService(f,'select public.record_sms_delivery_status($1,$2,$3,$4)',[
        delivery.id,'SM0123456789abcdef0123456789abcdef','undelivered','21610',
      ]);
      await setPhone(f,reuser,dispatchedPhone,'2026-02-01T00:00:00Z');
      await assert.rejects(saveSms(f,reuser),/suppressed|START/i);
    });
  }
});

test('SMS cutover uses immutable job creation time even when an old queued job expands later', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const user=f.golfers[2];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,'+15550001111','2026-01-01T00:00:00Z');
  await saveSms(f,user);
  const [{id:job}]=(await f.db.query(`insert into public.notification_jobs(
    tournament_id,notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body,status,scheduled_for,created_at)
    values($1,'draft_pick','captain_draft',$2,$2,'old-queued-cutover','Drafted','Body','queued','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z') returning id`,
  [f.tournament,user])).rows;
  const claimed=await asService(f,'select * from public.claim_sms_notification_deliveries(20)');
  assert.equal(claimed.length,1);
  assert.equal(new Date(claimed[0].job_created_at).toISOString(),'2025-01-01T00:00:00.000Z');
  await assert.rejects(f.db.query("update public.notification_jobs set created_at='2027-01-01T00:00:00Z' where id=$1",[job]),/created_at|immutable/i);
});

test('21614 suppresses only its delivery and does not create a durable opt-out', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const user=f.golfers[2];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  await setPhone(f,user,'+15550001111','2026-01-01T00:00:00Z');
  await saveSms(f,user);
  const delivery=await addDraftDelivery(f,{user,key:'21614-test',status:'processing'});
  await authorizeDelivery(f,delivery,'+15550001111','2026-01-01T00:00:00Z');
  await asService(f,'select public.complete_sms_notification_deliveries($1)',[JSON.stringify([{
    delivery_id:delivery.id,status:'failed',error_code:'21614',error:'Not a mobile number',
  }])]);
  assert.deepEqual(await f.rows(`select channel,status from public.notification_deliveries
    where job_id=(select job_id from public.notification_deliveries where id=$1) order by channel`,[delivery.id]),[
    {channel:'email',status:'pending'},{channel:'sms',status:'suppressed'},
  ]);
  assert.equal((await f.rows('select draft_pick_channel from public.notification_preferences where tournament_id=$1 and user_id=$2',[f.tournament,user]))[0].draft_pick_channel,'sms');
  assert.equal((await f.rows('select count(*)::int as count from private.notification_sms_suppressions'))[0].count,0);
});

test('canceled is a terminal provider failure and cannot be downgraded by sent', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const user=f.golfers[2];
  const delivery=await addDraftDelivery(f,{user,key:'canceled-test',status:'accepted'});
  await f.db.query(`insert into private.notification_sms_dispatch_ledger(
    delivery_id,recipient_user_id,phone_e164,phone_confirmed_at,consent_granted_at,consent_version,provider_message_sid,provider_status)
    values($1,$2,$3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','draft-pick-v1','SMcanceled','accepted')`,
  [delivery.id,user,['+1','5550003333'].join('')]);
  await f.db.query("update public.notification_deliveries set provider_message_sid='SMcanceled' where id=$1",[delivery.id]);
  await asService(f,'select public.record_sms_delivery_status($1,$2,$3,$4)',[delivery.id,'SMcanceled','canceled',null]);
  await asService(f,'select public.record_sms_delivery_status($1,$2,$3,$4)',[delivery.id,'SMcanceled','sent',null]);
  assert.deepEqual((await f.rows('select status,provider_status from public.notification_deliveries where id=$1',[delivery.id]))[0],{
    status:'failed',provider_status:'canceled',
  });
});

test('provider status ranks strictly increase and exact duplicates preserve audit timestamps', async t => {
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const user=f.golfers[2];
  await addAuthPhones(f);
  await configureSmsRollout(f,[user]);
  const phone=['+1','5550001111'].join('');
  await setPhone(f,user,phone,'2026-01-01T00:00:00Z');
  await saveSms(f,user);
  const delivery=await addDraftDelivery(f,{user,key:'strict-status-rank',status:'processing'});
  await authorizeDelivery(f,delivery,phone,'2026-01-01T00:00:00Z');
  const callback=(status,errorCode=null)=>asService(f,'select public.record_sms_delivery_status($1,$2,$3,$4)',[
    delivery.id,'SM0123456789abcdef0123456789abcdef',status,errorCode,
  ]);
  await callback('sending');
  const [sending]=await f.rows(`select provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]);
  await asService(f,'select public.complete_sms_notification_deliveries($1)',[JSON.stringify([{
    delivery_id:delivery.id,status:'accepted',provider_message_sid:'SM0123456789abcdef0123456789abcdef',provider_status:'queued',
  }])]);
  assert.deepEqual((await f.rows(`select provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]))[0],sending,
  'API completion after a fast callback must not regress provider state');
  await asService(f,'select public.complete_sms_notification_deliveries($1)',[JSON.stringify([{
    delivery_id:delivery.id,status:'unknown',error:'Timed out after request transmission',
  }])]);
  assert.deepEqual((await f.rows(`select provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]))[0],sending,
  'an unknown API outcome after a fast callback must preserve public provider state');
  await callback('accepted');
  assert.deepEqual((await f.rows(`select provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]))[0],sending);
  await callback('sending');
  assert.deepEqual((await f.rows(`select provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]))[0],sending);
  await callback('sending','21610');
  const [optedOut]=await f.rows(`select status,provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]);
  assert.equal(optedOut.status,'suppressed');
  assert.equal(new Date(optedOut.provider_status_updated_at).getTime(),new Date(sending.provider_status_updated_at).getTime());
  assert.equal((await f.rows(`select count(*)::int as count from private.notification_sms_suppressions
    where phone_e164=$1 and cleared_at is null`,[phone]))[0].count,1);
  await callback('sending','21610');
  assert.deepEqual((await f.rows(`select status,provider_status,provider_status_updated_at,updated_at
    from public.notification_deliveries where id=$1`,[delivery.id]))[0],optedOut);
});

test('migration locks draft entries first and preserves cached-client policies with only legacy write-column grants', async t => {
  const source=await readFile(migration059,'utf8');
  assert.match(source,/^begin;\s*lock table public\.captain_draft_entries in share row exclusive mode;/i);
  const completeStart=source.indexOf('create or replace function public.complete_sms_notification_deliveries');
  const callbackStart=source.indexOf('create or replace function public.record_sms_delivery_status');
  const completeSource=source.slice(completeStart,callbackStart);
  const ledgerLock=completeSource.indexOf('from private.notification_sms_dispatch_ledger');
  const deliveryLock=completeSource.indexOf('from public.notification_deliveries');
  assert.ok(ledgerLock>0&&deliveryLock>ledgerLock,'SMS completion must lock ledger before delivery, matching callback order');
  assert.doesNotMatch(source,/drop policy if exists "members (?:create|update) their notification preferences"/i);
  const f=await draftFixture(59); t.after(()=>f.db.close());
  const policies=await f.rows(`select policyname from pg_policies where schemaname='public' and tablename='notification_preferences' order by policyname`);
  assert.deepEqual(policies.map(row=>row.policyname),[
    'members create their notification preferences','members update their notification preferences','members view their notification preferences',
  ]);
  const grants=await f.rows(`select privilege_type,column_name from information_schema.column_privileges
    where table_schema='public' and table_name='notification_preferences' and grantee='authenticated'
      and privilege_type in ('INSERT','SELECT','UPDATE') order by privilege_type,column_name`);
  const legacy=['new_member_admin_enabled','reminders_enabled','schedule_updates_enabled','tournament_id','updated_at','user_id'];
  assert.deepEqual(grants.filter(row=>row.privilege_type==='INSERT').map(row=>row.column_name).sort(),legacy);
  assert.deepEqual(grants.filter(row=>row.privilege_type==='UPDATE').map(row=>row.column_name).sort(),legacy);
  assert.deepEqual(grants.filter(row=>row.privilege_type==='SELECT').map(row=>row.column_name).sort(),[
    'created_at',...legacy,
  ].sort());
  assert.deepEqual(await f.rows(`select privilege_type from information_schema.table_privileges
    where table_schema='public' and table_name='notification_preferences' and grantee='authenticated'
      and privilege_type='SELECT'`),[]);
  const member=f.golfers[2];
  await f.as(member,`select tournament_id,user_id,reminders_enabled,schedule_updates_enabled,
    new_member_admin_enabled,created_at,updated_at from public.notification_preferences where user_id=$1`,[member]);
  await assert.rejects(f.as(member,'select draft_pick_channel from public.notification_preferences where user_id=$1',[member]),/permission|denied/i);
  const privateGrants=await f.rows(`select grantee,table_name,privilege_type from information_schema.table_privileges
    where table_schema='private' and table_name in (
      'notification_sms_dispatch_ledger','notification_sms_suppressions','notification_sms_rollout_config','notification_sms_rollout_members'
    ) and grantee in ('anon','authenticated','service_role')`);
  assert.deepEqual(privateGrants,[]);
  const ledgerForeignKeys=await f.rows(`select c.confdeltype from pg_constraint c
    join pg_class r on r.oid=c.conrelid join pg_namespace n on n.oid=r.relnamespace
    where n.nspname='private' and r.relname='notification_sms_dispatch_ledger' and c.contype='f'`);
  assert.deepEqual(ledgerForeignKeys,[]);
});
