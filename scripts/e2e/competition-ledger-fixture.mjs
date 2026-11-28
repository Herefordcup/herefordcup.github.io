import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createMixedEntryFixture } from './mixed-entry-fixture.mjs';

const migration = new URL('../../supabase/migrations/046_competition_totals_archive.sql', import.meta.url);
export const applyLedger = async db => db.exec(await readFile(migration, 'utf8'));
export const first = async (db, sql, args = []) => (await db.query(sql, args)).rows[0];

// Contract-only DB. Always stop at the released 042 boundary. Never open a URL,
// replace genuine provider views, seed a real provider table, or change the shared runner.
export async function ledgerFixture() {
  const f = await createMixedEntryFixture({ throughMigration: 42 });
  try {
    await f.db.exec('create schema ledger_test');
    for (const kind of ['pair_scramble', 'skills']) {
      for (const [suffix, columns] of [
        ['events', 'tournament_id uuid, event_id uuid, finished boolean' + (kind === 'skills' ? ', no_cup_awards boolean not null default false' : '')],
        ['rows', 'tournament_id uuid, source_id uuid, display_order integer, event_name text, result_label text, blue_points numeric, white_points numeric'],
      ]) {
        const name = `${kind}_cup_${suffix}`;
        assert.equal((await first(f.db, 'select to_regclass($1) as rel', [`public.${name}`])).rel, null,
          'Stand-ins must never replace a genuine provider');
        await f.db.exec(`create table ledger_test.${name} (${columns});
          create view public.${name} with (security_invoker = true) as select * from ledger_test.${name};
          revoke all on public.${name}, ledger_test.${name} from public, anon, authenticated;`);
      }
    }
    return f;
  } catch (error) {
    await f.db.close();
    throw error;
  }
}

// Synthetic independent editions in the in-memory DB. The two nominated users
// are an approved participant and an organizer; the other memberships stay pending.
export async function edition(f, year, status = 'live', name = 'Ledger Cup') {
  const id = randomUUID();
  await f.db.query(`insert into public.tournaments(id,name,slug,edition_year,status,starts_on,ends_on,created_by)
    values ($1,$2,$3,$4,$5,make_date($4,4,10),make_date($4,4,12),$6)`,
  [id, name, `ledger-${id}`, year, status, f.admin]);
  for (const [user, role, team] of [[f.blue, 'player', 'cardinal'], [f.white, 'admin', 'silver']]) {
    await f.db.query(`insert into public.tournament_memberships(tournament_id,user_id,role,team,status)
      values ($1,$2,$3,$4,'active') on conflict(tournament_id,user_id) do update
      set status=excluded.status, role=excluded.role, team=excluded.team`, [id, user, role, team]);
  }
  return id;
}

export const totals = async (f, actor, tournament) =>
  (await f.as(actor, 'select public.get_competition_totals($1) as totals', [tournament]))[0].totals;
export const preview = db => db.transaction(async tx => {
  await tx.exec('set local role anon');
  return (await first(tx, 'select public.get_public_tournament_preview() as preview')).preview;
});

// Only these helpers touch the deliberately malformed-capable, TEST-ONLY inputs.
function provider(kind) {
  assert.ok(['pair_scramble', 'skills'].includes(kind));
  return `ledger_test.${kind}_cup_`;
}
export async function event(db, kind, tournament, finished, id = randomUUID()) {
  await db.query(`insert into ${provider(kind)}events (tournament_id,event_id,finished) values ($1,$2,$3)`, [tournament, id, finished]);
  return id;
}
export async function result(db, kind, tournament, order, name, label, blue, white, id = randomUUID()) {
  await db.query(`insert into ${provider(kind)}rows values ($1,$2,$3,$4,$5,$6,$7)`,
    [tournament, id, order, name, label, blue, white]);
  return id;
}

// Real 041 entry paths, not stand-ins: one mixed Singles match with two nines,
// plus a single genuine Texas squad card. Neither source contributes to the extras RPC.
export async function playExistingFormats(f) {
  await f.db.query("update public.tournaments set starts_on='2099-03-19', ends_on='2099-03-21', status='live' where id=$1", [f.tournament]);
  const ordinary = await f.plan({ outcomeFormat: 'singles' });
  for (const user of [f.blue,f.white]) {
    await f.saveScores(user, await f.openRound(user,ordinary.id), Array.from({length:9},(_,i) => ({hole_number:i+1,gross_score:4})));
  }
  for (let hole=10; hole<=14; hole++) await f.saveOutcome(f.blue,ordinary.outcome.id,hole,'silver');
  assert.equal((await f.complete(f.white,ordinary.id)).already_final, true);
  const session = { tournament_id:f.tournament, course_id:f.tee.course_id, tee_id:f.tee.id, name:'Texas Cup',
    session_label:'Afternoon', starts_at:'2099-03-20T18:00:00Z', start_hole:1, end_hole:2, required_tee_shots:1 };
  const squad = { label:'Blue squad',side:'cardinal',squad_number:1,player_ids:[f.blue,f.bluePartner] };
  const [{ id }] = await f.as(f.admin,'select public.save_texas_scramble_plan($1,$2) as id',[JSON.stringify(session),JSON.stringify([squad])]);
  const texas = await first(f.db,'select id,match_id,segment_id from public.texas_scramble_squads where session_id=$1',[id]);
  await f.as(f.blue,'select public.submit_texas_scramble_hole($1,1,3,$2)', [texas.id,f.blue]);
  await f.as(f.bluePartner,'select public.submit_texas_scramble_hole($1,2,4,$2)', [texas.id,f.bluePartner]);
  assert.deepEqual(await first(f.db,'select status,points::int from public.texas_scramble_squads where id=$1',[texas.id]),
    {status:'final',points:1});
  return { ordinary, texas };
}
