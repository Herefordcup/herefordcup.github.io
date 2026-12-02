import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../google-apps-script/notification-worker.gs', import.meta.url), 'utf8');
const endpoint = 'https://worker.example.invalid/process-notifications';
const workerHeader = 'test-worker-only';
const message = {
  delivery_id: '11111111-1111-4111-8111-111111111111',
  to: 'golfer@example.invalid', subject: 'Fixture subject', body: 'Fixture body',
};

// Run the checked-in Apps Script. Only the Google services are substituted.
function worker({ quota = 1, locked = false, messages = [message], onComplete, onSend } = {}) {
  const requests = [], mail = [];
  const properties = new Map([
    ['SUPABASE_NOTIFICATION_FUNCTION_URL', endpoint], ['NOTIFICATION_WORKER_SECRET', workerHeader],
  ]);
  let releases = 0;
  const run = runInNewContext(`${source}\nrunNotificationWorker`, {
    LockService: { getScriptLock: () => ({ tryLock: () => !locked, releaseLock: () => { releases++; } }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => properties.get(key), setProperty: (key, value) => properties.set(key, value),
    }) },
    MailApp: {
      getRemainingDailyQuota: () => quota,
      sendEmail: envelope => { onSend?.(envelope); mail.push({ ...envelope }); },
    },
    UrlFetchApp: { fetch: (url, options) => {
      assert.equal(url, endpoint);
      assert.equal(options.method, 'post');
      assert.deepEqual({ ...options.headers }, { 'x-notification-secret': workerHeader });
      const request = JSON.parse(options.payload);
      requests.push(request);
      const body = request.action === 'claim' ? { messages }
        : request.action === 'complete' ? onComplete?.(request) ?? { completed: request.results.length }
        : { error: 'Unsupported fixture action' };
      return { getResponseCode: () => body.error ? 500 : 200, getContentText: () => JSON.stringify(body) };
    } },
  });
  return { run, requests, mail, properties, get releases() { return releases; } };
}

test('Gmail worker goes directly to email and retries a lost acknowledgement without resending', () => {
  let attempts = 0;
  const w = worker({ onComplete: () => ++attempts === 1 ? { error: 'Lost acknowledgement' } : undefined });
  assert.throws(w.run, /Lost acknowledgement/);
  w.run();
  const claim = { action: 'claim', limit: 1 };
  const complete = { action: 'complete', results: [{ delivery_id: message.delivery_id, status: 'sent' }] };
  assert.deepEqual(w.requests, [claim, complete, claim, complete]);
  assert.deepEqual(w.mail, [{ to: message.to, subject: message.subject, body: message.body, name: 'Hereford Cup' }]);
  assert.equal(w.releases, 2);
});

test('a busy lock or exhausted Gmail quota leaves the email queue untouched', () => {
  for (const [options, releases] of [[{ locked: true }, 0], [{ quota: 0 }, 1]]) {
    const w = worker(options);
    w.run();
    assert.deepEqual(w.requests, []);
    assert.deepEqual(w.mail, []);
    assert.equal(w.releases, releases);
  }
});

test('a failed Gmail send remains retryable and is cached only after Gmail accepts it', () => {
  let attempts = 0;
  const w = worker({ onSend: () => { if (++attempts === 1) throw new Error(`MailApp refused ${message.to}`); } });
  w.run();
  assert.equal(w.properties.has('SENT_DELIVERY_IDS'), false);
  assert.equal(w.requests[1].results[0].status, 'failed');
  assert.equal(w.requests[1].results[0].error, 'Email delivery failed', 'do not transmit addresses in provider errors');
  w.run();
  assert.equal(w.requests[3].results[0].status, 'sent');
  assert.ok(JSON.parse(w.properties.get('SENT_DELIVERY_IDS'))[message.delivery_id]);
  assert.equal(w.mail.length, 1);
});

test('claims are capped at twenty and Gmail never sends beyond its remaining recipient quota', () => {
  const second = { ...message, delivery_id: '22222222-2222-4222-8222-222222222222' };
  const low = worker({ quota: 1, messages: [message, second] });
  low.run();
  assert.deepEqual(low.requests, [
    { action: 'claim', limit: 1 },
    { action: 'complete', results: [{ delivery_id: message.delivery_id, status: 'sent' }] },
  ]);
  assert.equal(low.mail.length, 1);

  const high = worker({ quota: 100, messages: [] });
  high.run();
  assert.deepEqual(high.requests, [{ action: 'claim', limit: 20 }]);
});
