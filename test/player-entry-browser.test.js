import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const origin = 'http://127.0.0.1';

// Local, unauthenticated render only. No network, credentials or real email.
async function fixture(t, path, width, height) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const p = await browser.newPage({
    viewport: { width, height },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.route('**/*', (route) => {
    const r = route.request(),
      u = new URL(r.url());
    if (u.origin !== origin || r.method() !== 'GET') return route.abort();
    const module = (body) => route.fulfill({ contentType: 'text/javascript', body });
    if (u.pathname === '/src/config.js')
      return module(
        `export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='';`
      );
    if (u.pathname === '/src/supabase.js' && u.search !== '?fixture')
      return module(`
      export * from './supabase.js?fixture';
      export const getCurrentSession=async()=>window.sessionForTest??null;
      export const waitForPasswordRecovery=async()=>null;
      export const loadPublicTournamentPreview=async()=>null;
      export const loadLegacyArchive=async()=>[];
      export const signInWithGoogle=async()=>{window.googleLaunches=(window.googleLaunches||0)+1;};`);
    if (!/^\/(index\.html|portal\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/[\w./-]+)$/.test(u.pathname))
      return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL('..' + u.pathname, import.meta.url)) });
  });
  await p.goto(`${origin}/${path}`);
  await p.evaluate(() => document.fonts.ready);
  t.after(() => assert.deepEqual(errors, []));
  return p;
}

for (const path of ['index.html', 'portal.html'])
  test(`${path}: real Google and email entry fit without scrolling`, async (t) => {
    const p = await fixture(t, path, 375, 667);
    if (path === 'index.html') await p.getByRole('link', { name: 'Player sign in' }).click();
    await expect(p.locator('#emailAuthSubmit')).toBeVisible();
    if (path === 'index.html') await expect(p.getByRole('dialog')).toBeVisible();
    for (const [width, height] of [
      [375, 667],
      [320, 568],
      [390, 844],
      [1366, 768],
    ]) {
      await p.setViewportSize({ width, height });
      const boxes = await p.evaluate(() =>
        ['googleSignIn', 'emailAddress', 'emailPassword', 'emailAuthSubmit'].map((id) => {
          const el = document.getElementById(id),
            r = el.getBoundingClientRect();
          return {
            y: r.y,
            bottom: r.bottom,
            h: r.height,
            x: r.x,
            right: r.right,
            size: parseFloat(getComputedStyle(el).fontSize),
          };
        })
      );
      assert.ok(boxes[0].bottom < boxes[1].y, 'Google is first');
      assert.ok(
        boxes.every((b) => b.y >= 0 && b.x >= 0 && b.right <= width + 1 && b.bottom <= height && b.h >= 44),
        JSON.stringify(boxes)
      );
      assert.ok(boxes[1].size >= 16 && boxes[2].size >= 16);
    }
    assert.equal(
      await p.locator('#emailAuthForm input:not([type=hidden])').evaluateAll((es) => es.every((e) => !e.value)),
      true
    );
    await p.locator('#emailAuthSubmit').click();
    await expect(p.locator('#authMessage')).toContainText('valid email');
    await p.locator('#authModeSignUp').click();
    await expect(p.locator('#displayNameField')).toBeVisible();
    await expect(p.locator('#authAccessNote')).toContainText(/verify.*sign in.*approval/i);
    await p.locator('#authModeSignIn').click();
    await expect(p.locator('#forgotPassword')).toBeVisible();
    await p.locator('#googleSignIn').click();
    await expect.poll(() => p.evaluate(() => window.googleLaunches)).toBe(1);
    if (path === 'index.html') {
      await p.keyboard.press('Escape');
      await expect(p.locator('#authView')).toHaveCount(0);
      await expect(p.locator('[data-player]')).toBeFocused();
    }
  });

test('direct recovery route leaves an unverified visitor locked out of password changes', async (t) => {
  const p = await fixture(t, 'portal.html?recovery=1', 390, 667);
  await expect(p.locator('#authMessage')).toContainText('invalid or has expired');
  await expect(p.locator('#emailAuthSubmit')).toBeDisabled();
  await expect(p.locator('#providerAccess')).toBeHidden();
  await expect(p.locator('#emailAddress')).toBeHidden();
  await expect(p.locator('#dashboardView')).toBeHidden();
});
test('an existing account goes straight to the real portal instead of another sign-in form', async (t) => {
  const page = await fixture(t, 'index.html', 390, 844);
  await page.evaluate(() => {
    window.sessionForTest = { user: { id: 'existing' } };
  });
  await page.locator('[data-player]').click();
  await expect(page).toHaveURL(`${origin}/portal.html`);
});
