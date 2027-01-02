import { createMixedEntryFixture } from '../../scripts/e2e/mixed-entry-fixture.mjs';

// Production planner, tee binding, handicap snapshots and player RPCs. The
// fixture tee is rated 72/113, par 72, with stroke indexes 1 through 18.
export async function pickupField(t, { throughMigration = Infinity, handicaps = [0, 0, 0, 0] } = {}) {
  const f = await createMixedEntryFixture({ throughMigration });
  t.after(() => f.db.close());
  const { tournament: cup, players, admin, tee, as } = f;
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  await rows(`update tournaments set slug='hereford-cup-2027',edition_year=2027,status='live',
    starts_on='2027-03-18',ends_on='2027-03-21' where id=$1`, [cup]);
  for (const [i, p] of players.entries()) {
    await rows('update profiles set display_name=$2,handicap_index=$3 where id=$1', [p.user_id, `Golfer ${i + 1}`, handicaps[i]]);
  }
  const nine = (start, indexes = [0, 1, 2, 3]) => ({
    start_hole: start, end_hole: start + 8, format: indexes.length === 2 ? 'singles' : 'fourball',
    scoring_mode: 'net', handicap_allowance: indexes.length === 2 ? 100 : 90, point_value: 1, entry_mode: 'individual_scores',
    players: indexes.map((i, j) => ({ ...players[i], playing_order: j + 1 })),
  });
  const plan = async (...nines) => {
    const payload = nines.map((s, i) => ({ ...s, segment_number: i + 1 }));
    const [{ id }] = await as(admin, 'select public.save_cup_side_match_plan($1,$2,$3) id', [JSON.stringify({
      tournament_id: cup, course_id: tee.course_id, name: 'Weekend group', session: 'Morning', starts_at: '2027-03-20T12:30Z',
    }), JSON.stringify(payload), tee.id]);
    const saved = await rows('select * from match_segments where match_id=$1 order by start_hole', [id]);
    return saved.map((s, i) => ({ ...s, players: nines[i].players }));
  };
  const post = async (s, h, side, gross) => {
    const owners = s.players.filter(p => p.side === side);
    const scores = owners.map(({ user_id }, i) => ({ user_id, gross_score: Array.isArray(gross) ? gross[i] : gross }));
    return (await as(owners[0].user_id, 'select public.submit_cup_side_hole($1,$2,$3,$4,$5,$6) r',
      [cup, s.match_id, s.id, tee.id, h, JSON.stringify(scores)]))[0].r;
  };
  const play = async (s, h, blue, white) => {
    await post(s, h, 'cardinal', blue);
    return post(s, h, 'silver', white);
  };
  const read = async (actor, s) => (await as(actor, 'select public.get_cup_side_card($1,$2) r', [cup, s.match_id]))[0].r;
  const pickup = async (actor, s, revision, teeId = tee.id) => (await as(actor,
    'select public.finish_cup_side_nine($1,$2,$3,$4,$5) r', [cup, s.match_id, s.id, teeId, revision]))[0].r;
  return { ...f, cup, rows, nine, plan, post, play, read, pickup };
}
