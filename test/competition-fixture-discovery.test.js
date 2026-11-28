import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = new URL('../', import.meta.url);
const cli = fileURLToPath(new URL('node_modules/@playwright/test/cli.js', root));
const env = { ...process.env, E2E_USER_EMAIL: `${randomBytes(8).toString('hex')}@local.test`,
  E2E_USER_PASSWORD: randomBytes(20).toString('hex'), E2E_FIXTURE_FILE: fileURLToPath(new URL('package.json', root)) };
// --list needs no Supabase, seeded identities, browser or private matrix manifest.
for (const name of ['E2E_SUPABASE_URL', 'E2E_SUPABASE_PUBLISHABLE_KEY', 'E2E_SERVICE_ROLE_KEY']) delete env[name];
async function list(...args) {
  const { stdout } = await run(process.execPath, [cli, 'test', '--list', '--reporter=json', ...args], { cwd: fileURLToPath(root), env, windowsHide: true });
  const report = JSON.parse(stdout);
  assert.equal(report.errors.length, 0);
  const specs = suites => suites.flatMap(s => [...(s.specs ?? []), ...specs(s.suites ?? [])]);
  return specs(report.suites);
}

test('Playwright discovers one serial competition journey only in the default non-scramble lane', async () => {
  const [smoke, texas, matrix] = await Promise.all([
    list('--grep-invert', '@scramble'), list('--grep', '@scramble'), list('--config', 'playwright.matrix.config.mjs'),
  ]);
  const competition = suite => suite.filter(s => s.file.endsWith('competition-tools.spec.mjs'));
  assert.equal(competition(smoke).length, 1, 'competition landing must be a discovered default-lane test');
  assert.ok(competition(smoke)[0].tags.includes('competition')); // JSON reporter omits the @ prefix.
  assert.ok(smoke.some(s => s.file.endsWith('portal-admin.smoke.spec.mjs')));
  assert.ok(texas.some(s => s.file.endsWith('texas-scramble.spec.mjs')));
  assert.ok(matrix.some(s => s.file.endsWith('four-admin-scenarios.spec.mjs')));
  assert.equal(competition(texas).length, 0);
  assert.equal(competition(matrix).length, 0);
});

test('the landing spec does not attach private form values, DOM snapshots or identity-bearing diffs to CI reports', async () => {
  const source = await readFile(new URL('e2e/competition-tools.spec.mjs', root), 'utf8');
  // Playwright's locator matchers attach a whole-page ARIA snapshot on failure, even with trace off.
  assert.ok(!/\.to(?:BeVisible|BeHidden|HaveText|ContainText|HaveAttribute|HaveJSProperty|HaveURL)\(/.test(source), 'poll for booleans instead of snapshot-producing locator matchers');
  assert.ok(!/\.fill\((?:actor|process\.env)|\.storageState\(|\.attach\(|console\.log\(/.test(source));
  assert.ok(source.includes('element.requestSubmit(') && source.includes('element.reset()'));
  assert.ok(source.includes('page.close()'), 'close pages before contexts so failure teardown cannot collect their snapshots');
});
