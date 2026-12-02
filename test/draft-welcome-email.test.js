import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { draftFixture } from './fixtures/captain-draft.mjs';

const closing = 'Your captain has seen your swing and picked you anyway. Welcome aboard.';
const introduction = side => `You were selected for Team ${side} in the Hereford Cup captain draft.`;
const migration = new URL('../supabase/migrations/061_draft_pick_email_welcome.sql', import.meta.url);
async function open(t, through) {
  const f = await draftFixture(through); t.after(() => f.db.close());
  const [blue,white,first,second] = f.golfers;
  await f.as(f.organizer, "select public.start_captain_draft($1,$2,$3,$4,'cardinal','alternating')", [f.tournament,blue,white,[first,second]]);
  return { f, first, second, pickBlue: () => f.as(blue,'select public.pick_captain_draft($1,$2,1)',[f.tournament,first]),
    pickWhite: () => f.as(white,'select public.pick_captain_draft($1,$2,2)',[f.tournament,second]) };
}

test('new draft emails welcome the picked player on either team, with unchanged targeting and no test prefix', async t => {
  const {f,first,second,pickBlue,pickWhite} = await open(t,61);
  await pickBlue(); await pickWhite();
  const jobs = await f.rows("select recipient_user_id,subject,body from public.notification_jobs where tournament_id=$1 and notification_type='draft_pick' order by subject",[f.tournament]);
  assert.deepEqual(jobs, [[first,'Blue'],[second,'White']].map(([id,side]) => ({recipient_user_id:id, subject:`You were drafted to Team ${side}`, body:`${introduction(side)}\n\n${closing}`})));
});

test('installing the welcome copy leaves already-queued picks and deliveries alone', async t => {
  const {f,pickBlue,pickWhite,second} = await open(t,60); await pickBlue();
  const allJobs = () => f.rows('select * from public.notification_jobs order by id');
  const allDeliveries = () => f.rows('select * from public.notification_deliveries order by id');
  const before = await allJobs(), deliveries = await allDeliveries();
  assert.equal(before.find(j=>j.notification_type==='draft_pick').body,introduction('Blue'));
  await f.db.exec(await readFile(migration,'utf8'));
  assert.deepEqual(await allJobs(),before); assert.deepEqual(await allDeliveries(),deliveries);
  await pickWhite();
  assert.deepEqual(await f.rows("select body from public.notification_jobs where tournament_id=$1 and notification_type='draft_pick' and recipient_user_id=$2",[f.tournament,second]),[{body:`${introduction('White')}\n\n${closing}`}]);
});
