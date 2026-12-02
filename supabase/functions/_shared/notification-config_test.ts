import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateHealth } from './notification-config.ts';

const config = {
  NOTIFICATION_WORKER_SECRET: 'test-worker-only', SUPABASE_URL: 'https://fixture.example.invalid',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-only',
};

test('health reports only email readiness even if a stale rollout flag is still enabled', () => {
  assert.deepEqual(evaluateHealth({ ...config, NOTIFICATION_SMS_ENABLED: 'true' }), { ready: true, emailReady: true });
  for (const key of Object.keys(config)) {
    assert.deepEqual(evaluateHealth({ ...config, [key]: '' }), { ready: false, emailReady: false }, key);
  }
});
