import assert from 'node:assert/strict';
import test from 'node:test';

type Handler = (request: Request) => Response | Promise<Response>;

test('the retired public webhook returns an empty 410 for GET and POST without reading either request', async () => {
  // Capture the real entrypoint; never bind a socket or supply credentials.
  let handle: Handler | undefined;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Deno');
  const fetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'Deno', {
    configurable: true,
    value: { serve: (fn: Handler) => { handle = fn; } },
  });
  globalThis.fetch = () => assert.fail('retired webhook attempted a network request');
  try {
    await import('../twilio-webhooks/index.ts');
    assert.ok(handle, 'webhook entrypoint must register a handler');
    for (const method of ['GET', 'POST']) {
      const request = new Request('https://webhook.example.invalid/retired?fixture=private', {
        method, body: method === 'POST' ? 'private fixture body' : null,
      });
      const unread = new Proxy(request, { get: (_, property) => assert.fail(`read request.${String(property)}`) });
      const response = await handle(unread);
      assert.equal(response.status, 410, method);
      assert.equal(await response.text(), '', method);
      assert.equal(request.bodyUsed, false, method);
    }
  } finally {
    globalThis.fetch = fetch;
    if (original) Object.defineProperty(globalThis, 'Deno', original);
    else Reflect.deleteProperty(globalThis, 'Deno');
  }
});
