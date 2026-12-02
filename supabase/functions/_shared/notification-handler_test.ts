import assert from 'node:assert/strict';
import test from 'node:test';
import { handleNotificationRequest } from './notification-handler.ts';

const worker = 'test-worker-only';
const endpoint = 'https://worker.example.invalid/process-notifications';
const config = {
  NOTIFICATION_WORKER_SECRET: worker, SUPABASE_URL: 'https://fixture.example.invalid',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-only',
};
const deliveryId = '11111111-1111-4111-8111-111111111111';
const rejectedId = '22222222-2222-4222-8222-222222222222';

function post(action: string, fields = {}, header = worker) {
  return new Request(endpoint, { method: 'POST', headers: { 'x-notification-secret': header },
    body: JSON.stringify({ action, ...fields }) });
}

type Connect = Parameters<typeof handleNotificationRequest>[2];
function fixture(overrides: Record<string, string> = {}, connect: Connect = () => assert.fail('unexpected client')) {
  const env: Record<string, string> = { ...config, ...overrides };
  const reads: string[] = [];
  return { reads, handle: (request: Request) => handleNotificationRequest(request, name => {
    reads.push(name);
    return env[name];
  }, connect) };
}

test('the deployed worker’s legacy dispatch is a protected no-op regardless of its old rollout flag', async () => {
  for (const flag of ['true', 'false']) {
    const { handle, reads } = fixture({ NOTIFICATION_SMS_ENABLED: flag });
    assert.equal((await handle(post('dispatch_sms', { limit: 20 }, 'wrong'))).status, 401);
    const response = await handle(post('dispatch_sms', { limit: 20 }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sms: { enabled: false, dispatched: 0, reason: 'disabled' } });
    assert.deepEqual(reads, ['NOTIFICATION_WORKER_SECRET', 'NOTIFICATION_WORKER_SECRET']);
  }
});

test('worker authentication precedes parsing, health, recipient lookup and acknowledgements', async () => {
  for (const action of ['health', 'claim', 'complete', 'dispatch_sms']) {
    for (const [server, supplied] of [[worker, ''], [worker, 'wrong'], ['', '']]) {
      const request = post(action, {}, supplied);
      const { handle, reads } = fixture({ NOTIFICATION_WORKER_SECRET: server });
      const denied = await handle(request);
      assert.equal(denied.status, 401);
      assert.deepEqual(await denied.json(), { error: 'Unauthorized' });
      assert.equal(request.bodyUsed, false);
      assert.deepEqual(reads, ['NOTIFICATION_WORKER_SECRET']);
    }
  }
});

test('health returns only the email readiness flags and cannot create a database client', async () => {
  for (const ready of [true, false]) {
    const { handle, reads } = fixture({ SUPABASE_SERVICE_ROLE_KEY: ready ? config.SUPABASE_SERVICE_ROLE_KEY : '' });
    const response = await handle(post('health'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { ready, emailReady: ready });
    assert.deepEqual(reads, Object.keys(config));
    if (!ready) assert.equal((await handle(post('claim'))).status, 500);
  }
});

test('only the exact legacy action is acknowledged; malformed and unknown requests never open a client', async () => {
  const { handle } = fixture();
  assert.equal((await handle(new Request(endpoint))).status, 405);
  for (const body of ['{', 'null', '[]', '{}', JSON.stringify({ action: 'dispatch_sms_extra' })]) {
    const response = await handle(new Request(endpoint, { method: 'POST', headers: { 'x-notification-secret': worker }, body }));
    assert.equal(response.status, 400, body);
  }
});

test('after the old worker preamble, email claim privately resolves accounts and completes only validated deliveries', async () => {
  const operations: unknown[] = [];
  const delivery = { delivery_id: deliveryId, recipient_user_id: 'fixture-member', subject: 'Fixture subject', body: 'Fixture body' };
  const missing = { ...delivery, delivery_id: rejectedId, recipient_user_id: 'fixture-missing' };
  const { handle } = fixture({}, (url, key) => {
    assert.equal(url, config.SUPABASE_URL);
    assert.equal(key, config.SUPABASE_SERVICE_ROLE_KEY);
    return {
      rpc: (name, args) => {
        operations.push([name, args]);
        if (name === 'claim_notification_deliveries') return Promise.resolve({ data: [delivery, missing], error: null });
        assert.equal(name, 'complete_notification_deliveries');
        return Promise.resolve({ data: null, error: null });
      },
      auth: { admin: { getUserById: id => {
        operations.push(['getUserById', id]);
        const user = id === 'fixture-member' ? { email: ' golfer@example.invalid ', user_metadata: 'private' } : null;
        return Promise.resolve({ data: { user }, error: null });
      } } },
    };
  });
  assert.equal((await handle(post('dispatch_sms', { limit: 20 }))).status, 200);
  assert.deepEqual(operations, []);
  const claim = await handle(post('claim', { limit: 250, to: 'not-the-recipient@example.invalid' }));
  assert.equal(claim.status, 200);
  assert.equal(claim.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await claim.json(), { messages: [{ delivery_id: deliveryId, to: 'golfer@example.invalid', subject: delivery.subject, body: delivery.body }] });
  const complete = await handle(post('complete', { results: [{ delivery_id: deliveryId, status: 'sent', to: 'not-stored@example.invalid' }] }));
  assert.deepEqual(await complete.json(), { completed: 1 });
  assert.deepEqual(operations, [
    ['claim_notification_deliveries', { target_limit: 50 }],
    ['getUserById', 'fixture-member'], ['getUserById', 'fixture-missing'],
    ['complete_notification_deliveries', { delivery_results: [{ delivery_id: rejectedId, status: 'failed', error: 'Recipient account has no deliverable email address' }] }],
    ['complete_notification_deliveries', { delivery_results: [{ delivery_id: deliveryId, status: 'sent', error: '' }] }],
  ]);
});

test('invalid acknowledgements write nothing and a refused acknowledgement is not reported as completed', async () => {
  const writes: unknown[] = [];
  const { handle } = fixture({}, () => ({
    rpc: (name, args) => { writes.push([name, args]); return Promise.resolve({ error: 'private fixture database message' }); },
    auth: { admin: { getUserById: () => assert.fail('unexpected user lookup') } },
  }));
  const valid = { delivery_id: deliveryId, status: 'failed', error: 'Provider rejected fixture@example.invalid' };
  for (const results of ['invalid', [null], [{ ...valid, delivery_id: 'invalid' }], [{ ...valid, status: 'accepted' }], Array(51).fill(valid)]) {
    assert.equal((await handle(post('complete', { results }))).status, 400);
  }
  assert.deepEqual(writes, []);
  const response = await handle(post('complete', { results: [valid] }));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Unable to complete notifications' });
  assert.deepEqual(writes, [['complete_notification_deliveries', { delivery_results: [{ ...valid, error: 'Email delivery failed' }] }]]);
});
