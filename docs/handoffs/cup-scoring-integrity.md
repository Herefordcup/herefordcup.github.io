# Hereford Cup · scoring corrections and statistics

Candidate branch `fix/cup-scoring-integrity`, based on [the itinerary release](https://github.com/Herefordcup/herefordcup.github.io/commit/eb5f0f6634722a4d497f4bbdfe74922ba2c51560). Use the PR’s **Hermes continuation** and the lookup below for its number and tested head. This is a handoff, not evidence of a merge or deployment.

## What to check

- **Texas Scramble.** In [Admin → Scorecards](https://herefordcup.github.io/admin.html?tool=scorecards), open the same submitted hole twice. Correct gross in one window, then change only the drive in the other. The second form must say the change was **not saved**. Check the updated gross and driver, close and reopen, then submit the intended drive correction with a reason. A lost response is different: refresh the page and check history first. Use synthetic players and a disposable stack for these writes, never the live links.
- [066](../../supabase/migrations/066_texas_correction_revision.sql) adds a per-hole revision starting at 1. The seven-argument `correct_team_score_entry` checks the revision **under the original lock** and increments it with the audited change. `HC066` is a stale edit; no result, points or audit change. The six-argument form retains hole-winner behavior but cannot correct Texas scores. Old pages must be refreshed. Both Admin editors and [Play](https://herefordcup.github.io/portal.html) send the displayed revision, not one fetched on submit. `src/score-correction-state.js` shares the retry rules; conflict recovery reads only. Contributions and the zero-point floor are unchanged.
- **Singles.** [The outing projection](../../src/stats.js) leaves `official_round_statistics` and the Cup ledger match-specific. In Pinehurst 2027 it combines the two complementary nines for each golfer who switches between two finalized tee-bound Singles cards. Require the same course, tee and Eastern day, starts no more than 40 minutes apart (the full scheduled window), two distinct returning opponents and the reciprocal swap. Missing, ambiguous or unrelated rounds stay separate. Home, Stats and Players use this same projection. Two days at five strokes per hole should show 2 rounds, 36 holes and a 90 average for both the returning golfer and the golfer switching cards.
- **Past Trips.** [067](../../supabase/migrations/067_texas_archive_net_par.sql) separates signed margin from awarded points. Net 70 on par 68 means 2 over and zero points; even is at net par. The [public results](https://herefordcup.github.io/past-trips.html) still show the recorded allocation. A private, one-time set of pre-upgrade zero-margin sources keeps old publication replays exact without rewriting legacy results. Do not repopulate that set on replay. Source and result drift must still fail.

## Reproduce and release

Use a separate checkout, Node 22+, npm, Chrome, Git and the authenticated GitHub CLI. Compare the PR head with the reviewed head before checking it out. Do not overwrite another working copy.

```sh
REPO=Herefordcup/herefordcup.github.io
BRANCH=fix/cup-scoring-integrity
gh pr list -R "$REPO" --state all --head "$BRANCH" --json number,url,headRefOid,baseRefOid,mergeCommit,state
git fetch origin "$BRANCH"
git switch --detach "$TESTED_HEAD"
npm ci --include=dev --ignore-scripts
node --test --test-concurrency=3 test/texas-correction-revision.test.js test/admin-team-correction-dom.test.js test/scorecard-hole-editor.test.js test/portal-hole-edit.test.js test/singles-outing-stats.test.js test/texas-archive-net-par.test.js test/deployment-workflow.test.js test/2027-release-graph.test.js
npm test
npx -y deno@2.9.6 test --node-modules-dir=auto supabase/functions/_shared/
npx -y deno@2.9.6 check --node-modules-dir=auto supabase/functions/process-notifications/index.ts supabase/functions/twilio-webhooks/index.ts
gh run list -R "$REPO" --event pull_request --workflow disposable-e2e.yml --commit "$TESTED_HEAD"
```

The local tests use synthetic data, migrated PGlite and Chrome. This is not a substitute for [disposable CI](../../.github/workflows/disposable-e2e.yml) with real loopback Supabase authentication, PostgREST, concurrent writes, stored results and teardown. Check the smoke job and all four dependent journeys. The [separate four-player workflow](../../.github/workflows/qa-scenario-matrix.yml) uses its own synthetic field. Do not publish personal golf inputs, create QA accounts in production, change live teams, or dispatch notifications.

Only a reviewed, authorized merge to protected `main` starts [production](../../.github/workflows/production.yml). Existing configuration includes `SUPABASE_PROJECT_ID`, `SUPABASE_MIGRATION_HISTORY_READY`, `SUPABASE_ACCESS_TOKEN` and `NOTIFICATION_WORKER_SECRET`. No new service, credentials or package are required. Confirm the merge tree, full tests, exact history through `067` and Pages deployment on that SHA. Check all four entrypoints and their changed imports (`cup-scoring-1`), including the lazy hole editor, in a clean browser. Verify live pages read-only. If delivery fails, check which migrations committed before retrying. Never remove revisions, restore an unguarded writer or drop replay data as a frontend rollback; use a reviewed forward fix with new cache keys.
