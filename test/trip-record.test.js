import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLegacyArchive } from '../src/supabase.js';
import * as legacy from '../src/legacy.js';

const tied = {
  edition_year: 2025,
  status: 'completed',
  score_confidence: 'confirmed',
  cardinal_total: 26,
  silver_total: 26,
  final_score: 'Blue 26 – White 26',
  published: true,
};
const completed = {
  ...tied,
  edition_year: 2026,
  winner_name: 'White Team',
  cardinal_total: 18,
  silver_total: 23,
  final_score: 'Blue 18 - White 23',
};
const planned = { ...completed, status: 'planned', edition_year: 2027 };
const archive = [
  planned,
  tied,
  completed,
  { status: 'completed', edition_year: 2024, winner_name: 'Team Blue', published: true },
  { status: 'completed', edition_year: 2023, winner_name: 'Blue', published: true },
  { ...completed, published: false, edition_year: 2022 },
];

test('all-time record counts published winners and confirmed ties, not drafts or unknowns', () => {
  const rows = archive.concat({ ...tied, edition_year: 2021, score_confidence: 'unresolved' });
  assert.deepEqual(legacy.tripRecord?.(rows), { blue: 2, white: 1, ties: 1 });
  assert.equal(legacy.initialEdition(rows).edition_year, 2026);
  assert.equal(legacy.initialEdition(rows, '2025').edition_year, 2025);
  assert.equal(legacy.initialEdition(rows, '2022').edition_year, 2026);
  assert.equal(legacy.initialEdition(rows, '2027').edition_year, 2027);
});

test('home reads only published edition summaries; no scorecards, photos or signing', async () => {
  const calls = [];
  const query = {
    select(columns) {
      calls.push(['columns', columns]);
      return this;
    },
    eq(...args) {
      calls.push(args);
      return this;
    },
    order(...args) {
      calls.push(args);
      return this;
    },
    then(resolve) {
      resolve({ data: [completed] });
    },
  };
  const client = {
    from(table) {
      calls.push(table);
      return query;
    },
  };
  assert.deepEqual(await loadLegacyArchive({ summaryOnly: true, client }), [completed]);
  assert.equal(calls[0], 'legacy_editions');
  assert.doesNotMatch(calls[1][1], /\*|legacy_results|legacy_photos|notes|storage_path|story/);
  assert.match(calls[1][1], /score_confidence/);
  assert.deepEqual(calls[2], ['published', true]);
  calls.length = 0;
  await loadLegacyArchive({ year: 2026, client });
  assert.match(calls[1][1], /legacy_results\(/);
  assert.doesNotMatch(calls[1][1], /legacy_photos|notes|\*/);
  assert.ok(calls.some((c) => c[0] === 'edition_year' && c[1] === 2026));
  assert.ok(calls.some((c) => c[0] === 'published' && c[1] === true));
});

test('quick results show a round breakdown only when it matches the actual final', () => {
  const game = { event_group: 'Round 1 - Scramble', cardinal_points: 18, silver_points: 23 };
  const results = (rows) => legacy.verifiedGroups?.({ ...completed, legacy_results: rows });
  assert.equal(results([game])?.length, 1);
  assert.deepEqual(results([{ ...game, cardinal_points: 17 }]), []);
  assert.deepEqual(results([{ ...game, public_visible: false }]), []);
  assert.deepEqual(results([{ ...game, confidence: 'unresolved', points_available: 41 }]), []);
  assert.deepEqual(results([{ ...game, cardinal_points: null }]), []);
});
