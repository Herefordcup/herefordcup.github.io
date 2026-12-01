import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { draftFixture } from './fixtures/captain-draft.mjs';

const migration059 = new URL('../supabase/migrations/059_draft_pick_notification_channels.sql', import.meta.url);

async function openedDraft(t, through = 59) {
  const f = await draftFixture(through);
  t.after(() => f.db.close());
  const [blue, white, ...pool] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [
    f.tournament, blue, white, pool,
  ]);
  return { f, blue, white, pool };
}

async function jobs(f) {
  return f.rows(`select notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body,status
    from public.notification_jobs where notification_type='draft_pick' order by created_at,id`);
}

test('one successful captain pick atomically queues one targeted Blue draft-pick job', async t => {
  const { f, blue, pool } = await openedDraft(t);
  await f.as(blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament, pool[0], 1]);
  assert.deepEqual(await jobs(f), [{
    notification_type: 'draft_pick',
    source_type: 'captain_draft',
    source_id: pool[0],
    recipient_user_id: pool[0],
    idempotency_key: `draft-pick:${f.tournament}:${pool[0]}`,
    subject: 'You were drafted to Team Blue',
    body: 'You were selected for Team Blue in the Hereford Cup captain draft.',
    status: 'queued',
  }]);
});

test('failed, read-only, and lost-response retry paths never create duplicate draft jobs', async t => {
  const { f, blue, white, pool } = await openedDraft(t);
  await f.read(blue);
  await assert.rejects(f.as(white, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[0],1]), /captain|turn/i);
  await assert.rejects(f.as(blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[0],2]), /changed|refresh/i);
  assert.deepEqual(await jobs(f), []);

  await f.as(blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[0],1]);
  await assert.rejects(f.as(blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[1],1]), /changed|refresh/i);
  await assert.rejects(f.as(white, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[0],2]), /available|pool/i);
  assert.equal((await jobs(f)).length, 1);
});

test('a queue failure rolls back both the pick and its membership assignment', async t => {
  const { f, blue, pool } = await openedDraft(t);
  await f.db.exec(`create function public.fail_draft_job_for_test() returns trigger language plpgsql as $$
    begin if new.notification_type='draft_pick' then raise exception 'forced queue failure'; end if; return new; end $$;
    create trigger fail_draft_job_for_test before insert on public.notification_jobs
    for each row execute function public.fail_draft_job_for_test();`);
  await assert.rejects(f.as(blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[0],1]), /forced queue failure/i);
  assert.deepEqual(await jobs(f), []);
  const [state] = await f.rows(`select e.side,e.pick_no,m.team,d.version from public.captain_draft_entries e
    join public.tournament_memberships m using(tournament_id,user_id)
    join public.captain_drafts d using(tournament_id)
    where e.tournament_id=$1 and e.user_id=$2`, [f.tournament,pool[0]]);
  assert.deepEqual(state, { side:null, pick_no:null, team:null, version:1 });
});

test('059 upgrades existing email data without backfilling historical draft picks', async t => {
  const f = await draftFixture(58); t.after(() => f.db.close());
  const [blue, white, chosen, ...pool] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [
    f.tournament, blue, white, [chosen, ...pool],
  ]);
  await f.as(blue, 'select public.pick_captain_draft($1,$2,1)', [f.tournament, chosen]);
  await f.db.query(`insert into public.notification_preferences(tournament_id,user_id,reminders_enabled)
    values($1,$2,false)`, [f.tournament, chosen]);
  const [{ id: jobId }] = (await f.db.query(`insert into public.notification_jobs(
      tournament_id,notification_type,source_type,source_id,idempotency_key,subject,body,status)
    values($1,'reminder','event',$2,'existing-email-job','Existing','Existing body','expanded') returning id`,
  [f.tournament,f.tournament])).rows;
  const [{ id: deliveryId }] = (await f.db.query(`insert into public.notification_deliveries(job_id,recipient_user_id,status)
    values($1,$2,'sent') returning id`, [jobId,chosen])).rows;

  await f.db.exec(await readFile(migration059,'utf8'));
  assert.deepEqual((await f.rows(`select reminders_enabled,draft_pick_channel,sms_consent_granted_at
    from public.notification_preferences where tournament_id=$1 and user_id=$2`,[f.tournament,chosen]))[0], {
    reminders_enabled:false, draft_pick_channel:'email', sms_consent_granted_at:null,
  });
  assert.deepEqual((await f.rows(`select id,channel,status from public.notification_deliveries where id=$1`,[deliveryId]))[0], {
    id:deliveryId, channel:'email', status:'sent',
  });
  assert.equal((await jobs(f)).length,0);
});

test('preference RPC defaults to email and requires a verified phone plus explicit SMS consent', async t => {
  const f = await draftFixture(59); t.after(() => f.db.close());
  const user = f.golfers[2];
  await f.db.exec('alter table auth.users add column phone text, add column phone_confirmed_at timestamptz');
  const read = () => f.as(user, 'select public.get_notification_preferences($1) as value', [f.tournament]);
  assert.deepEqual((await read())[0].value, {
    reminders_enabled:true,
    schedule_updates_enabled:true,
    new_member_admin_enabled:true,
    draft_pick_channel:'email',
    sms_consent_granted:false,
    phone_verified:false,
    masked_phone:null,
    sms_rollout_available:false,
  });
  const save = (channel, consent) => f.as(user,
    'select public.save_notification_preferences($1,$2,$3,$4,$5,$6) as value',
    [f.tournament,true,true,true,channel,consent]);
  await f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.configure_notification_sms_rollout(true,false,$1::uuid[])',[[user]]);
  });
  await assert.rejects(save('sms',false), /consent/i);
  await assert.rejects(save('both',true), /verified phone/i);
  await f.db.query('update auth.users set phone=$2,phone_confirmed_at=clock_timestamp() where id=$1', [user,'+15551234567']);
  const saved = (await save('both',true))[0].value;
  assert.equal(saved.draft_pick_channel,'both');
  assert.equal(saved.sms_consent_granted,true);
  assert.equal(saved.phone_verified,true);
  assert.equal(saved.masked_phone,'••• ••• 4567');
  assert.equal(saved.sms_rollout_available,true);
  assert.equal(Object.values(saved).some(value => String(value).includes('+1555')),false);
  assert.equal((await save('off',false))[0].value.draft_pick_channel,'off');
});

test('claiming expands each targeted draft job into only the selected channel deliveries', async t => {
  const { f, blue, white, pool } = await openedDraft(t);
  await f.db.exec('alter table auth.users add column phone text, add column phone_confirmed_at timestamptz');
  await f.db.exec("delete from public.notification_jobs where notification_type<>'draft_pick'");
  for (const [index,user] of pool.slice(0,4).entries()) {
    await f.db.query('update auth.users set phone=$2,phone_confirmed_at=clock_timestamp() where id=$1', [user,`+1555123000${index}`]);
  }
  await f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.configure_notification_sms_rollout(true,false,$1::uuid[])',[pool.slice(0,4)]);
  });
  const save = (user,channel,consent) => f.as(user,
    'select public.save_notification_preferences($1,true,true,true,$2,$3)', [f.tournament,channel,consent]);
  await save(pool[1],'sms',true);
  await save(pool[2],'both',true);
  await save(pool[3],'off',false);
  for (let index=0; index<4; index += 1) {
    await f.as(index%2 ? white : blue, 'select public.pick_captain_draft($1,$2,$3)', [f.tournament,pool[index],index+1]);
  }
  assert.deepEqual(await f.rows(`select recipient_user_id,subject from public.notification_jobs
    where notification_type='draft_pick' and recipient_user_id in ($1,$2) order by recipient_user_id`,[pool[0],pool[1]]),
  [{recipient_user_id:pool[0],subject:'You were drafted to Team Blue'},{recipient_user_id:pool[1],subject:'You were drafted to Team White'}]
    .sort((left,right)=>left.recipient_user_id.localeCompare(right.recipient_user_id)));
  const service = sql => f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    return (await tx.query(sql)).rows;
  });
  const email = await service('select * from public.claim_notification_deliveries(20)');
  assert.deepEqual(new Set(email.map(row => row.recipient_user_id)), new Set([pool[0],pool[2]]));
  const sms = await service('select * from public.claim_sms_notification_deliveries(20)');
  assert.deepEqual(new Set(sms.map(row => row.recipient_user_id)), new Set([pool[1],pool[2]]));
  const deliveries = await f.rows(`select recipient_user_id,channel from public.notification_deliveries
    where job_id in (select id from public.notification_jobs where notification_type='draft_pick')
    order by recipient_user_id,channel`);
  assert.deepEqual(deliveries.map(row => `${row.recipient_user_id}:${row.channel}`).sort(), [
    `${pool[0]}:email`,`${pool[1]}:sms`,`${pool[2]}:email`,`${pool[2]}:sms`,
  ].sort());
});

test('SMS provider callbacks are idempotent, ordered, and mark delivery only on delivered', async t => {
  const f = await draftFixture(59); t.after(() => f.db.close());
  const user=f.golfers[2];
  await f.db.exec('alter table auth.users add column phone text, add column phone_confirmed_at timestamptz');
  const [{id:job}] = (await f.db.query(`insert into public.notification_jobs(
    tournament_id,notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body,status)
    values($1,'draft_pick','captain_draft',$2,$2,'callback-test','Drafted Blue','Body','expanded') returning id`,
  [f.tournament,user])).rows;
  const [{id:delivery}] = (await f.db.query(`insert into public.notification_deliveries(job_id,recipient_user_id,channel,status,provider_message_sid)
    values($1,$2,'sms','accepted','SMcallback') returning id`,[job,user])).rows;
  await f.db.query(`insert into private.notification_sms_dispatch_ledger(
    delivery_id,recipient_user_id,phone_e164,phone_confirmed_at,consent_granted_at,consent_version,provider_message_sid,provider_status)
    values($1,$2,$3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','draft-pick-v1','SMcallback','accepted')`,[delivery,user,['+1','5550004444'].join('')]);
  const callback = (status,errorCode=null) => f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.record_sms_delivery_status($1,$2,$3,$4)',[delivery,'SMcallback',status,errorCode]);
  });
  await callback('delivered');
  const [delivered] = await f.rows('select status,provider_status,delivered_at from public.notification_deliveries where id=$1',[delivery]);
  assert.equal(delivered.status,'delivered'); assert.ok(delivered.delivered_at);
  await callback('sent'); await callback('delivered');
  assert.deepEqual((await f.rows('select status,provider_status,delivered_at from public.notification_deliveries where id=$1',[delivery]))[0],delivered);

  const [{id:optedOut}] = (await f.db.query(`insert into public.notification_deliveries(job_id,recipient_user_id,channel,status)
    values($1,$2,'sms','accepted') returning id`,[job,f.golfers[3]])).rows;
  await f.db.query(`insert into private.notification_sms_dispatch_ledger(
    delivery_id,recipient_user_id,phone_e164,phone_confirmed_at,consent_granted_at,consent_version)
    values($1,$2,$3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','draft-pick-v1')`,[optedOut,f.golfers[3],['+1','5550009999'].join('')]);
  await f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.record_sms_delivery_status($1,$2,$3,$4)',[optedOut,'SMoptout','undelivered','21610']);
  });
  assert.equal((await f.rows('select status from public.notification_deliveries where id=$1',[optedOut]))[0].status,'suppressed');
});

test('provider callback rejects a delivery UUID that has no authorized dispatch ledger row', async t => {
  const f = await draftFixture(59); t.after(() => f.db.close());
  await assert.rejects(f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.record_sms_delivery_status($1,$2,$3,$4)',[
      crypto.randomUUID(),'SM0123456789abcdef0123456789abcdef','delivered',null,
    ]);
  }),/ledger|SMS delivery not found|authorized/i);
});

test('a synchronous provider opt-out refusal suppresses future SMS without suppressing email', async t => {
  const f = await draftFixture(59); t.after(() => f.db.close());
  const user=f.golfers[2];
  await f.db.exec('alter table auth.users add column phone text, add column phone_confirmed_at timestamptz');
  await f.db.query("update auth.users set phone='+15555550123',phone_confirmed_at='2026-01-01T00:00:00Z' where id=$1",[user]);
  await f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.configure_notification_sms_rollout(true,false,$1::uuid[])',[[user]]);
  });
  await f.db.query(`insert into public.notification_preferences(
    tournament_id,user_id,draft_pick_channel,sms_consent_granted_at,sms_consent_version,sms_consent_phone_confirmed_at)
    values($1,$2,'both',clock_timestamp(),'draft-pick-v1','2026-01-01T00:00:00Z')`,[f.tournament,user]);
  const [{id:job}] = (await f.db.query(`insert into public.notification_jobs(
    tournament_id,notification_type,source_type,source_id,recipient_user_id,idempotency_key,subject,body,status)
    values($1,'draft_pick','captain_draft',$2,$2,'sync-optout-test','Drafted Blue','Body','expanded') returning id`,
  [f.tournament,user])).rows;
  const [{id:delivery,dispatch_token:dispatchToken}] = (await f.db.query(`insert into public.notification_deliveries(job_id,recipient_user_id,channel,status)
    values($1,$2,'sms','processing') returning id,dispatch_token`,[job,user])).rows;
  await f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select set_config('request.jwt.claim.role','service_role',true)");
    await tx.query('select public.authorize_sms_notification_delivery($1,$2,$3,$4)',[
      delivery,dispatchToken,'+15555550123','2026-01-01T00:00:00Z',
    ]);
    await tx.query('select public.complete_sms_notification_deliveries($1)',[JSON.stringify([{
      delivery_id:delivery,status:'failed',error_code:'21610',error:'Provider rejected recipient',
    }])]);
  });
  assert.equal((await f.rows('select status from public.notification_deliveries where id=$1',[delivery]))[0].status,'suppressed');
  assert.deepEqual((await f.rows(`select draft_pick_channel,sms_consent_granted_at from public.notification_preferences
    where tournament_id=$1 and user_id=$2`,[f.tournament,user]))[0],{draft_pick_channel:'email',sms_consent_granted_at:null});
});
