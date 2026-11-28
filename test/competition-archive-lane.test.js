import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const read=path=>readFile(new URL(`../${path}`,import.meta.url),'utf8');

test('competition archive journey gets a fresh isolated runner with no ordinary seed or production credentials',async()=>{
  const workflow=await read('.github/workflows/disposable-e2e.yml');
  const job=workflow.split(/\r?\n  competition-archive:\r?\n/)[1]||'';
  assert.match(job,/needs: smoke/);
  assert.match(job,/runs-on: ubuntu-latest/);
  assert.match(job,/supabase start --workdir/);
  assert.match(job,/supabase db reset --workdir "\$E2E_WORKDIR" --no-seed/);
  assert.ok(!/seed\.mjs|SUPABASE_ACCESS_TOKEN|\$\{\{\s*secrets\.|environment:\s*production/.test(job));
  assert.match(job,/E2E_COMPETITION_ARCHIVE_LANE: '1'/);
  assert.match(job,/e2e\/competition-tools\.spec\.mjs --grep @competition --workers=1 --retries=0 --reporter=line/);
  assert.match(job,/if: always\(\)\s+run: supabase stop --workdir "\$E2E_WORKDIR" --no-backup/);
  assert.match(job,/if: always\(\)\s+run: bash scripts\/e2e\/verify-competition-cleanup\.sh/);
  assert.doesNotMatch(job,/upload-artifact/);
});
