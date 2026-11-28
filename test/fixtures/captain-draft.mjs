import { randomUUID } from 'node:crypto';
import { createMixedEntryFixture } from '../../scripts/e2e/mixed-entry-fixture.mjs';

// Real baseline migrations and PostgreSQL roles; everything lives in memory.
export async function draftFixture(throughMigration = 43) {
  const f = await createMixedEntryFixture({ throughMigration });
  const { db, tournament, as, admin } = f;
  try {
    async function identity(name) {
      const id = randomUUID();
      await db.query('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)',
        [id, `${id}@local.test`, JSON.stringify({ full_name: name })]);
      return id;
    }
    async function member(id, { status = 'active', team = null, role = 'player', event = tournament } = {}) {
      await db.query(`insert into public.tournament_memberships(tournament_id,user_id,status,team,role)
        values($1,$2,$3,$4,$5) on conflict(tournament_id,user_id) do update
        set status=excluded.status,team=excluded.team,role=excluded.role`, [event, id, status, team, role]);
    }
    const golfers = [f.blue, f.white, f.bluePartner, f.whitePartner];
    for (let n = golfers.length; n < 16; n++) golfers.push(await identity(`Golfer ${n + 1}`));
    for (const [i, id] of golfers.entries()) {
      await member(id);
      await db.query('update public.profiles set display_name=$2 where id=$1', [id, `Golfer ${i + 1}`]);
    }
    const organizer = await identity('Organizer'), spectator = await identity('Roster guest');
    const pending = await identity('Awaiting approval'), outsider = await identity('Different event');
    await member(organizer, { role: 'admin' });
    await member(spectator, { team: 'silver' });
    await member(pending, { status: 'pending' });
    await db.query('delete from public.tournament_memberships where user_id=$1 and tournament_id=$2', [outsider, tournament]);
    const read = async (viewer, event = tournament) => (await as(viewer,
      'select public.get_captain_draft($1) as value', [event]))[0].value;
    const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
    const memberships = () => rows('select * from public.tournament_memberships order by tournament_id,user_id');
    return { db, as, admin, tournament, golfers, organizer, spectator, pending, outsider, member, read, rows, memberships };
  } catch (error) { await db.close(); throw error; }
}
