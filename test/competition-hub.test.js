import test from 'node:test';
import assert from 'node:assert/strict';

// A narrow supplemental read must never substitute zero for unavailable points.
test('loads the signed-in tournament’s validated supplemental result totals', async () => {
  const mod = await import('../src/competition-hub.js').catch(() => ({}));
  assert.equal(typeof mod.readCompetitionSummary, 'function', 'a tournament-scoped summary reader is required');
  const args = [];
  const expected = { blue: 1.5, white: 0.5, event_count: 2, pending_count: 1 };
  const client = { rpc: async (...call) => { args.push(call); return { data: expected, error: null }; } };
  assert.deepEqual(await mod.readCompetitionSummary(client, 'edition'), expected);
  assert.deepEqual(args, [['get_competition_totals', { target_tournament_id: 'edition' }]]);
  for (const result of [{ error: { message: 'Not available' } }, { data: null }, { data: { ...expected, blue: null } }, { data: { ...expected, white: -1 } }, { data: { ...expected, pending_count: 3 } }]) {
    await assert.rejects(() => mod.readCompetitionSummary({ rpc: async () => result }, 'edition'));
  }
});
