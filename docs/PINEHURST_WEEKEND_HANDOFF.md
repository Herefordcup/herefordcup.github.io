# Pinehurst visitor and player entry handoff

Approved change: move the Hereford Cup from its trip invitation to the daily tee sheet automatically. The published site is **not** a preview file. There is no date override, simulated score feed, fake login, roster or personal trip document in its runtime.

## Release and scope

- Repository: https://github.com/Herefordcup/herefordcup.github.io · branch `feat/pinehurst-weekend-home`, based on `a51a89c4dca5158d5974bc1f301c74ed572fd68a`. Resolve the PR number, tested head and final merge SHA with `gh pr list --state all --head feat/pinehurst-weekend-home --json number,headRefOid,mergeCommit,url`. The PR's continuation notes identify the exact candidate.
- Public entry points: https://herefordcup.github.io/ · https://herefordcup.github.io/portal.html · https://herefordcup.github.io/past-trips.html · https://herefordcup.github.io/admin.html . Preserve `#leaderboard`, `#matches`, `#itinerary`, `#legacy` and existing admin bookmarks. `?year=2025` on the full archive requests that published year.
- No schema, backend function, competition calculation, access-policy, or workflow changes. The shared Supabase import is versioned through every consuming entry point; the administrator change is cache invalidation only. Do not redeploy a local preview instead of the repository.

## Runtime

`src/app.js` uses the existing `get_public_tournament_preview` projection. Only the named 2027 edition uses the Pinehurst caption and optional Thursday. The public and member schedules use Eastern calendar dates; only the public UI reads the public feed. The current tab selection survives score refresh. The clock derives the first timed golf start, the current day's next published tee slot or window, and the next activity. A tee window is not a reservation for an individual. A visible page refreshes the feed every minute during the trip/live play, less often in preseason. A failed update is labeled; a withdrawn edition clears the board. No target or race-to calculation is used.

`portal.html` owns the sign-in markup. The homepage progressively enhances its portal link with that same form, using `src/player-access.js` for email and Google. Redirects, recovery proof, and pending/active membership are still handled by the portal and Supabase. The public homepage never calls the membership request RPC. The full portal and administrator tools remain the destinations for authorized work.

The homepage asks for published edition summaries only. The results sheet fetches a single published year's point columns; it only displays a per-event table if the public rows support both final totals. Missing history remains missing. Full scorecards and photos remain on Past Trips. Only that page signs photos for the selected year. The original illustrated landscape and its compact rendition live in `assets/pinehurst`, along with the fonts and their OFL notices.

## Resume and verify

From a clean checkout with Git, Node 22+, npm, and Google Chrome:

```sh
git fetch origin
git switch --detach origin/feat/pinehurst-weekend-home
npm ci --include=dev --ignore-scripts
node --test test/trip-clock.test.js test/trip-record.test.js test/pinehurst-browser.test.js test/player-entry-browser.test.js test/public-booking-itinerary-browser.test.js test/member-itinerary-browser.test.js
npm test
```

The browser regressions use disposable data. Inspect the exact PR's `Disposable authenticated browser smoke` run, including dependent competition journeys and cleanup. Do not use a member account or submit test scores against production. Test pre-trip, tournament morning, and after the last start by changing only the test browser clock. Check both narrow and wide screens, errors, the confirmed tie, keyboard tabs, image dialog and closed sign-in form. The Supabase client gets its public configuration from `src/config.js`; local simulation does not require a production secret.

## Publication boundary

A green PR is not a production deployment. After authorized squash merge to protected `main`, [Production deployment](../.github/workflows/production.yml) runs the tests, validates migration history, performs its dry run and migration check, verifies the existing functions, and builds/deploys Pages. Use the existing protected environment (`SUPABASE_PROJECT_ID`, `SUPABASE_MIGRATION_HISTORY_READY`, `SUPABASE_ACCESS_TOKEN`, `NOTIFICATION_WORKER_SECRET`); no changes to values are required. Check `gh run list --workflow production.yml --commit <merge-sha>` and `gh run view <run-id> --json headSha,attempt,status,conclusion,jobs`. Compare the live HTML, styles, image, fonts and versioned module graph to that commit. Only report live after those checks. Full provider login, membership writes and score submission are not part of live verification. For a rollback use a reviewed forward revert with fresh asset versions; leave the backend and historical data alone.
