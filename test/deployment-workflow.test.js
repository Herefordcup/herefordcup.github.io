import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  BASELINE_VERSIONS,
  localMigrationVersions,
  remoteMigrationVersions,
  verifyMigrationHistory,
} from '../scripts/verify-migration-history.mjs';

const root = new URL('../', import.meta.url);
const workflow = await readFile(new URL('.github/workflows/production.yml', root), 'utf8').catch(() => '');
const bootstrap = await readFile(new URL('.github/workflows/bootstrap-migration-history.yml', root), 'utf8').catch(() => '');
const readiness = await readFile(new URL('.github/workflows/deployment-readiness.yml', root), 'utf8').catch(() => '');

function listOutput(local, remote, remoteOnly = []) {
  const rows = local.map((version, index) => `   \`${version}\` | \`${remote[index] ?? ' '}\` | \`2026-01-01\``);
  rows.push(...remoteOnly.map(version => `   \` \` | \`${version}\` | \`2026-01-01\``));
  return `Local | Remote | Time\n------|--------|-----\n${rows.join('\n')}`;
}

test('production deploy runs only on main and strictly gates build and Pages deployment on migrations', () => {
  assert.match(workflow, /on:\s*[\s\S]*push:\s*[\s\S]*branches:\s*\[main\]/);
  assert.doesNotMatch(workflow, /workflow_dispatch:|pull_request:/);
  assert.match(workflow, /test:\s*[\s\S]*npm test/);
  assert.match(workflow, /migrate:\s*[\s\S]*needs: test[\s\S]*environment: production/);
  assert.match(workflow, /build:\s*[\s\S]*needs: migrate[\s\S]*jekyll-build-pages/);
  assert.match(workflow, /deploy:\s*[\s\S]*needs: build[\s\S]*pages: write[\s\S]*id-token: write[\s\S]*deploy-pages/);
});

test('a clean production test job runs the pinned email worker Deno tests and type-checks before publishing', () => {
  const testJob = /^  test:\s*\n([\s\S]*?)(?=^  migrate:)/m.exec(workflow)?.[1] ?? '';
  const steps = [...testJob.matchAll(/^\s*run:\s*(.+?)\s*$/gm)].map(match => match[1].trim());
  assert.deepEqual(steps.slice(0, 4), [
    'npm ci --include=dev --ignore-scripts',
    'npx -y deno@2.9.6 test --node-modules-dir=auto supabase/functions/_shared/',
    'npx -y deno@2.9.6 check --node-modules-dir=auto supabase/functions/process-notifications/index.ts supabase/functions/twilio-webhooks/index.ts',
    'npm test',
  ]);
  assert.doesNotMatch(testJob,/npx -y deno(?!@2\.9\.6)/);
});

test('production mutation paths are serialized, exact-project-scoped, and use step-scoped secrets', () => {
  assert.match(workflow, /concurrency:\s*[\s\S]*group: production-database/);
  assert.match(bootstrap, /concurrency:\s*[\s\S]*group: production-database/);
  assert.match(workflow, /PROJECT_REF: \$\{\{ vars\.SUPABASE_PROJECT_ID \}\}[\s\S]*test "\$PROJECT_REF" = "mqulycovrogurvmjcimt"/);
  assert.match(bootstrap, /PROJECT_REF: \$\{\{ vars\.SUPABASE_PROJECT_ID \}\}[\s\S]*test "\$PROJECT_REF" = "mqulycovrogurvmjcimt"/);
  assert.doesNotMatch(workflow, /--remote=\$\{\{/);
  assert.doesNotMatch(bootstrap, /--remote=\$\{\{/);
  assert.doesNotMatch(workflow, /migrate:[\s\S]{0,350}\n\s+env:\s*\n\s+SUPABASE_ACCESS_TOKEN/);
  assert.doesNotMatch(bootstrap, /bootstrap:[\s\S]{0,350}\n\s+env:\s*\n\s+SUPABASE_ACCESS_TOKEN/);
  assert.doesNotMatch(`${workflow}\n${bootstrap}`, /SUPABASE_(?:ACCESS_TOKEN|DB_PASSWORD):\s*[^$\s]/);
  assert.doesNotMatch(`${workflow}\n${bootstrap}`, /SUPABASE_DB_PASSWORD/);
  const patDeclaration = /SUPABASE_ACCESS_TOKEN:\s*\$\{\{ secrets\.SUPABASE_ACCESS_TOKEN \}\}/g;
  assert.equal([...workflow.matchAll(patDeclaration)].length, 6);
  assert.equal([...bootstrap.matchAll(patDeclaration)].length, 3);
  assert.equal([...readiness.matchAll(patDeclaration)].length, 1);
});

test('all production actions and the Supabase CLI are pinned', () => {
  const combined = `${workflow}\n${bootstrap}\n${readiness}`;
  assert.doesNotMatch(combined, /uses:\s*[^\s]+@v\d|version:\s*latest/);
  assert.match(combined, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/);
  assert.match(workflow, /actions\/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d/);
  assert.match(workflow, /actions\/upload-pages-artifact@5f327015a708106f6f1b7c9a633901af30fe80cb/);
  // actions/deploy-pages v5.0.1 uses Node 24 without runner compatibility overrides.
  assert.match(workflow, /^\s*uses: actions\/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346\s*$/m);
  assert.match(combined, /supabase\/setup-cli@689adcfb80d947100a1eab127289b97d1fb07b13[\s\S]*version: 3\.2\.0/);
  assert.doesNotMatch(combined, /actions\/checkout@11d5960a326750d5838078e36cf38b85af677262|supabase\/setup-cli@1dedf2c611547ede7232d26866dd3c56ab903bbb/);
});

test('bootstrap is main-only, confirmation-gated, and repairs exactly 001-028 without replaying SQL', () => {
  assert.match(bootstrap, /workflow_dispatch:/);
  assert.match(bootstrap, /test "\$GITHUB_REF" = "refs\/heads\/main"/);
  assert.match(bootstrap, /test "\$CONFIRMATION" = "MARK_001_TO_028_APPLIED"/);
  assert.match(bootstrap, /environment: production/);
  const repair = /supabase migration repair([\s\S]*?)--status applied/.exec(bootstrap)?.[1] ?? '';
  assert.deepEqual([...repair.matchAll(/\b\d{3}\b/g)].map(match => match[0]), BASELINE_VERSIONS);
  assert.doesNotMatch(repair, /\b029\b/);
  assert.match(bootstrap, /verify-migration-history\.mjs empty[\s\S]*migration repair[\s\S]*verify-migration-history\.mjs baseline/);
  assert.doesNotMatch(bootstrap, /supabase db push/);
});

test('migration history parser rejects incomplete, divergent, and unexpected histories', () => {
  const local = localMigrationVersions();
  const competitionRelease = [...BASELINE_VERSIONS, '029', '030', '031', '032', '033', '034', '035', '036', '037', '038', '039', '040', '041', '042', '043', '044', '045', '046'];
  const weekendRelease = [...competitionRelease,'047','048'];
  const playingRulesRelease = [...weekendRelease,'049','050','051','052'];
  const sideCards = [...playingRulesRelease,'053','054','055'];
  const matchupRelease=[...sideCards,'056'];
  const priorNotifications = [...matchupRelease,'057','058','059'];
  const emailOnlyRelease = [...priorNotifications,'060'];
  const draftWelcomeRelease = [...emailOnlyRelease,'061'];
  const thursdayNotesRelease = [...draftWelcomeRelease,'062'];
  const teeTimesRelease = [...thursdayNotesRelease,'063'];
  const presetTeamsRelease = [...teeTimesRelease,'064'];
  const beforeScoringFixes = [...presetTeamsRelease,'065'];
  const versionedTexas = [...beforeScoringFixes,'066'];
  const scoringFixes = [...versionedTexas,'067'];
  const dailySchedule = [...scoringFixes,'068'];
  const fridayPairs = [...dailySchedule,'069'];
  const tournamentActivation = [...fridayPairs,'070'];
  const pickups = [...tournamentActivation,'071'];
  assert.deepEqual(local, [...pickups,'072']);
  for (const partial of [teeTimesRelease,presetTeamsRelease,beforeScoringFixes,versionedTexas,scoringFixes,dailySchedule,fridayPairs,tournamentActivation,pickups]) {
    assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, partial), local));
    assert.throws(() => verifyMigrationHistory('complete', listOutput(local, partial), local), /every checked-out migration/);
  }
  assert.throws(() => verifyMigrationHistory('prefix', listOutput(local, [...teeTimesRelease,'065']), local), /valid local migration prefix/);
  assert.throws(() => verifyMigrationHistory('prefix', listOutput(local, [...beforeScoringFixes,'067']), local), /valid local migration prefix/);
  for (const [older, skipped] of [[scoringFixes,'069'],[dailySchedule,'070'],[fridayPairs,'071'],[tournamentActivation,'072']]) {
    assert.throws(() => verifyMigrationHistory('prefix', listOutput(local, [...older,skipped]), local), /valid local migration prefix/);
  }
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, thursdayNotesRelease), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, thursdayNotesRelease), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, draftWelcomeRelease), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, draftWelcomeRelease), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, emailOnlyRelease), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, emailOnlyRelease), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, priorNotifications), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, priorNotifications), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, matchupRelease), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, matchupRelease), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, sideCards), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, sideCards), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, playingRulesRelease), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, playingRulesRelease), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, weekendRelease), local));
  assert.throws(() => verifyMigrationHistory('complete', listOutput(local, weekendRelease), local), /every checked-out migration/);
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', listOutput(local, competitionRelease), local));
  const empty = listOutput(local, []);
  const baseline = listOutput(local, BASELINE_VERSIONS);
  const complete = listOutput(local, local);
  assert.deepEqual(remoteMigrationVersions(baseline), BASELINE_VERSIONS);
  assert.doesNotThrow(() => verifyMigrationHistory('empty', empty, local));
  assert.doesNotThrow(() => verifyMigrationHistory('baseline', baseline, local));
  assert.doesNotThrow(() => verifyMigrationHistory('prefix', baseline, local));
  assert.doesNotThrow(() => verifyMigrationHistory('complete', complete, local));
  assert.throws(() => verifyMigrationHistory('baseline', complete, local), /exactly 001-028/);
  assert.throws(() => verifyMigrationHistory('prefix', listOutput(local, BASELINE_VERSIONS.slice(0, 27)), local), /missing/);
  const divergent = [...BASELINE_VERSIONS.slice(0, 27), '029'];
  assert.throws(() => verifyMigrationHistory('prefix', listOutput(local, divergent), local), /valid local migration prefix/);
  const remoteOnly = listOutput(local, BASELINE_VERSIONS, ['999']);
  assert.deepEqual(remoteMigrationVersions(remoteOnly), [...BASELINE_VERSIONS, '999']);
  assert.throws(() => verifyMigrationHistory('empty', listOutput(local, [], ['999']), local), /must be empty/);
  assert.throws(() => verifyMigrationHistory('baseline', remoteOnly, local), /exactly 001-028/);
  assert.throws(() => verifyMigrationHistory('prefix', remoteOnly, local), /valid local migration prefix/);
  assert.throws(() => verifyMigrationHistory('complete', remoteOnly, local), /every checked-out migration/);
  assert.throws(() => remoteMigrationVersions('unexpected output'), /missing the Local\/Remote header/);
  assert.throws(() => remoteMigrationVersions('Local | Remote | Time\n------|--------|-----'), /contains no migration rows/);
  assert.throws(
    () => remoteMigrationVersions('Local | Remote | Time\n------|--------|-----\n`001` | `unexpected` | `-`'),
    /Unrecognized Supabase migration row/,
  );
});

test('production verifies a valid prefix before push and an exact history afterward', () => {
  assert.match(workflow, /migration list[\s\S]*verify-migration-history\.mjs prefix[\s\S]*db push[\s\S]*--dry-run[\s\S]*db push[\s\S]*--yes[\s\S]*migration list[\s\S]*verify-migration-history\.mjs complete/);
});

test('production checks Edge Function read access before any database mutation', () => {
  assert.match(
    workflow,
    /functions list --remote="\$PROJECT_REF"[\s\S]*verify-migration-history\.mjs prefix[\s\S]*db push[\s\S]*--dry-run[\s\S]*db push[\s\S]*--yes/,
  );
});

test('daily deployment readiness reports expiring or under-scoped credentials without mutating production', () => {
  assert.match(readiness, /schedule:\s*[\s\S]*cron:\s*['"]0 13 \* \* \*['"]/);
  assert.match(readiness, /workflow_dispatch:/);
  assert.match(readiness, /environment: production/);
  assert.match(readiness, /SUPABASE_ACCESS_TOKEN_EXPIRES_ON/);
  assert.match(readiness, /functions list --remote="\$PROJECT_REF"/);
  assert.match(readiness, /migration list --remote="\$PROJECT_REF"/);
  assert.match(readiness, /NOTIFICATION_WORKER_SECRET/);
  assert.match(readiness, /\"action\":\"health\"/);
  assert.match(readiness, /emailReady/);
  assert.doesNotMatch(readiness, /twilio|smsReady/i, 'email readiness is independent of the retired provider');
  assert.match(readiness, /issues: write[\s\S]*gh issue/);
  assert.ok(readiness.includes('GH_REPO: ${{ github.repository }}'));
  assert.ok(readiness.includes('gh issue list --search "\\"$title\\" in:title" --state all'));
  assert.doesNotMatch(readiness, /gh issue list --state all --limit 100/);
  assert.doesNotMatch(readiness, /db push|functions deploy|migration repair/);
});

test('production deploys notification functions after migration verification, reads them back, and passes health before Pages', () => {
  assert.match(
    workflow,
    /verify-migration-history\.mjs complete[\s\S]*functions deploy twilio-webhooks --remote="\$PROJECT_REF" --use-api --yes[\s\S]*functions list --remote="\$PROJECT_REF"[\s\S]*grep -F 'twilio-webhooks'[\s\S]*functions deploy process-notifications --remote="\$PROJECT_REF" --use-api --yes/,
  );
  assert.match(workflow, /functions deploy process-notifications[\s\S]*functions list --remote="\$PROJECT_REF"[\s\S]*grep -F 'process-notifications'[\s\S]*grep -F 'twilio-webhooks'/);
  assert.match(workflow, /x-notification-secret: \$NOTIFICATION_WORKER_SECRET[\s\S]*\"action\":\"health\"/);
  assert.match(workflow, /test -n "\$NOTIFICATION_WORKER_SECRET"[\s\S]*db push[^\n]*--dry-run/, 'missing worker secret must fail before migrations');
  assert.match(workflow, /twilio-webhooks[\s\S]*curl[^\n]*%\{http_code\}[\s\S]*test "\$retired_status" = '410'/, 'read back the retired endpoint without dispatching a notification');
  assert.match(workflow, /emailReady[\s\S]*build:\s*[\s\S]*needs: migrate/);
});

test('pull requests exercise the same offline email handler tests and type-check as production', async () => {
  const smoke = await readFile(new URL('../.github/workflows/disposable-e2e.yml', import.meta.url), 'utf8');
  const checks = /run: (npx -y deno@[^\n\r]+)/g;
  const expected = [...workflow.matchAll(checks)].map(match => match[1]);
  assert.equal(expected.length, 2);
  assert.deepEqual([...smoke.matchAll(checks)].map(match => match[1]), expected);
});

test('production keeps commentary deployment in the migrated Edge Function release before Pages build', () => {
  assert.match(
    workflow,
    /verify-migration-history\.mjs complete[\s\S]*functions deploy generate-match-commentary --remote="\$PROJECT_REF" --use-api --yes[\s\S]*build:\s*[\s\S]*needs: migrate/,
  );
});
