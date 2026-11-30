import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fixture from '../scripts/e2e/competition-fixture.mjs';
const secret = () => randomBytes(24).toString('hex');
const localEnv = () => ({ E2E_SUPABASE_URL: 'http://127.0.0.1:54321', E2E_SERVICE_ROLE_KEY: secret(),
  E2E_SUPABASE_PUBLISHABLE_KEY: secret(), E2E_USER_PASSWORD: secret() });

test('rejects a missing, hosted or misconfigured URL before reading a key, starting the journey or sending any request', async () => {
  assert.equal(typeof fixture.withCompetitionFixture, 'function', 'a guarded competition fixture is required');
  for (const url of [undefined, 'https://example.invalid', 'http://127.0.0.1:54322', 'https://localhost:54321']) {
    const env = new Proxy({}, { get: (_, key) => {
      assert.equal(key, 'E2E_SUPABASE_URL', 'validate the project boundary first');
      return url;
    } });
    const unexpected = () => { throw new Error('unexpected fixture side effect'); };
    await assert.rejects(fixture.withCompetitionFixture(unexpected, env, unexpected), /disposable loopback Supabase/);
  }
});

test('requires complete disposable credentials and refuses a competing live tournament before creating accounts', async () => {
  const unused = () => { throw new Error('unexpected fixture side effect'); };
  for (const [key, value] of [['E2E_SERVICE_ROLE_KEY', ''], ['E2E_SUPABASE_PUBLISHABLE_KEY', ''], ['E2E_USER_PASSWORD', 'short']]) {
    await assert.rejects(fixture.withCompetitionFixture(unused, { ...localEnv(), [key]: value }, unused), /disposable runner configuration/);
  }
  const env = localEnv();
  let calls = 0;
  const occupied = async (endpoint, options) => {
    ++calls;
    const url = new URL(endpoint);
    assert.equal(url.origin, env.E2E_SUPABASE_URL);
    assert.equal(url.pathname, '/rest/v1/tournaments');
    assert.equal(url.searchParams.get('status'), 'eq.live');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(options.headers.apikey === env.E2E_SERVICE_ROLE_KEY);
    return Response.json([{ status: 'live' }]);
  };
  await assert.rejects(fixture.withCompetitionFixture(unused, env, occupied), /another live tournament/i);
  assert.equal(calls, 1);
});

test('an unknown journey or Friday setup outside a standalone stack refuses before the first request',async () => {
  for(const [settings,why] of [[{E2E_COMPETITION_JOURNEY:'fridy'},/unrecognized competition journey/i],[{E2E_COMPETITION_JOURNEY:'weekend'},/requires a standalone stack/i]]) {
    let requests=0; const unexpected=()=>{requests++;throw new Error('unexpected fixture side effect');};
    await assert.rejects(fixture.withCompetitionFixture(unexpected,{...localEnv(),...settings},unexpected),why);
    assert.equal(requests,0);
  }
});

test('transport failures expose only operation and status, never server bodies, URLs, credentials or identities', async () => {
  const env = localEnv();
  const unexpected = () => { throw new Error('unexpected fixture side effect'); };
  const denied = async () => Response.json({ message: env.E2E_USER_PASSWORD }, { status: 403 });
  await assert.rejects(fixture.withCompetitionFixture(unexpected, env, denied), { message: 'Competition fixture: GET tournaments returned HTTP 403.' });
  const unreachable = async () => { throw new Error(env.E2E_SERVICE_ROLE_KEY); };
  await assert.rejects(fixture.withCompetitionFixture(unexpected, env, unreachable), { message: 'Competition fixture: GET tournaments failed.' });
});

test('isolated browsers permit only the local UI/API and credential-free Supabase client module downloads', () => {
  assert.equal(typeof fixture.allowCompetitionBrowserRequest, 'function', 'browser destinations must be constrained');
  const api = localEnv().E2E_SUPABASE_URL;
  const web = 'http://127.0.0.1:4173';
  const allowed = (url, method = 'GET', type = 'script', headers = {}) => fixture.allowCompetitionBrowserRequest({
    url: () => url, method: () => method, resourceType: () => type, headers: () => headers,
  }, web, api);
  assert.ok(allowed(`${web}/portal.html`, 'GET', 'document'));
  assert.ok(allowed(`${api}/auth/v1/token`, 'POST', 'fetch'));
  assert.ok(allowed('https://esm.sh/@supabase/supabase-js@2'));
  assert.equal(allowed('https://example.invalid/auth/v1/token', 'POST', 'fetch'), false);
  assert.equal(allowed('http://127.0.0.1:6543/rest/v1/profiles'), false);
  assert.equal(allowed('https://esm.sh/somewhere', 'POST', 'fetch'), false);
  assert.equal(allowed('https://esm.sh/somewhere', 'GET', 'script', { authorization: secret() }), false);
  assert.equal(allowed('https://esm.sh/somewhere', 'GET', 'script', { apikey: secret() }), false);
  assert.throws(() => fixture.allowCompetitionBrowserRequest(null, web, 'https://example.invalid'), /disposable loopback Supabase/);
  assert.throws(() => fixture.allowCompetitionBrowserRequest(null, 'https://example.invalid', api), /disposable web origin/);
});

test('an unreadable preflight or a claimed/manual 2027 archive cannot authorize any writes', async () => {
  const unused = () => { throw new Error('unexpected journey'); };
  for (const [mode, reason] of [['malformed', /invalid live tournament preflight/], ['claimed', /unclaimed planned 2027/], ['manual', /unclaimed planned 2027/]]) {
    const env = { ...localEnv(), E2E_COMPETITION_ARCHIVE_LANE: '1' };
    let writes = 0;
    const transport = async (url, { method }) => {
      if (method !== 'GET') { ++writes; return Response.json({}, { status: 409 }); }
      if (mode === 'malformed') return Response.json({});
      if (url.pathname === '/rest/v1/legacy_editions') return Response.json([{ id: randomUUID(), edition_year: 2027,
        status: mode === 'claimed' ? 'completed' : 'planned', source_tournament_id: mode === 'claimed' ? randomUUID() : null,
        winner_name: null, runner_up_name: null, final_score: null, expected_points: null, cardinal_total: null, silver_total: null, score_confidence: 'unresolved' }]);
      if (url.pathname === '/rest/v1/legacy_results' && mode === 'manual') return Response.json([{ id: randomUUID() }]);
      return Response.json([]);
    };
    await assert.rejects(fixture.withCompetitionFixture(unused, env, transport), reason);
    assert.equal(writes, 0);
  }
});
