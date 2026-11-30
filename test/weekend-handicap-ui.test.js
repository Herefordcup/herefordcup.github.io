import assert from 'node:assert/strict';
import test from 'node:test';
import { readCompetitionPlayers } from '../src/competition-hub.js';

test('competition tools receive null only for missing indices, not scratch or plus golfers', async () => {
  const profiles = [
    { display_name: 'New', handicap_index: 0, handicap_needs_entry: true },
    { display_name: 'Scratch', handicap_index: 0, handicap_needs_entry: false },
    { display_name: 'Legacy', handicap_index: 0 },
    { display_name: 'Plus', handicap_index: -2.4 },
    { display_name: 'Invalid', handicap_index: '  ' },
    { display_name: 'Club', handicap_index: 12.7 },
  ];
  const filters = {};
  const client = { from(table) {
    assert.equal(table, 'tournament_memberships');
    let fields;
    return {
      select(columns) { fields = columns.match(/profiles!tournament_memberships_user_id_fkey\(([^)]+)\)/)[1].split(',').map(s => s.trim()); return this; },
      eq(key, value) { filters[key] = value; return this; },
      order() { return { data: profiles.map((profile, i) => ({ user_id: `member-${i}`, status: 'active', role: 'player', team: 'silver',
        profiles: Object.fromEntries(Object.entries(profile).filter(([key]) => fields.includes(key))) })) }; },
    };
  } };
  const players = await readCompetitionPlayers(client, 'cup');
  assert.deepEqual(filters, { tournament_id: 'cup', status: 'active' });
  assert.deepEqual(players.map(p => [p.name, p.handicap]), [
    ['Club', 12.7], ['Invalid', null], ['Legacy', 0], ['New', null], ['Plus', -2.4], ['Scratch', 0],
  ]);
});
