# Hereford Cup · mobile and archive update

**Source:** [Herefordcup/herefordcup.github.io](https://github.com/Herefordcup/herefordcup.github.io), `feat/cup-mobile-polish`, based on [the Friday numbering release](https://github.com/Herefordcup/herefordcup.github.io/commit/b241ec44d066b3f3bc7d1f6794417d36d155bb22). The PR’s Hermes continuation section identifies the tested head. Resolve its number and current deployment state rather than relying on this handoff as a release receipt.

## What changed

- [Home](https://herefordcup.github.io/) uses a 1,200 × 608 WebP rendition of the same landscape for high-density phones. The 960 and 2,100 pixel originals remain available. The reduction applies to the image, not every request on the page.
- `src/invitation.js` labels the existing pre-trip timer. It uses the earliest timed golf start, including Thursday’s optional round. The second line uses the earliest published competitive event in Eastern time. No second clock or tournament data edits. The in-trip tee window and itinerary controls are unchanged.
- `src/app.js` labels the last successful public read, not the last score entry. The age advances locally. A failed or stalled refresh keeps the last known scores and the selected day, with a read-only Retry. A withdrawn tournament clears the board. Reconnection triggers a new read; older responses cannot replace the new view.
- [Past Trips](https://herefordcup.github.io/past-trips.html) defaults to Results. `?year=2025` still opens that published edition. `src/past-trips.js` owns the Results/Photos switch; `src/legacy.js` renders only the chosen published trip. The existing full archive read includes photo metadata. Signing and thumbnail loading start only on Photos. Switching years detaches the previous gallery. Returning to Photos can reuse current links and refreshes them near their one-hour expiry. Home’s results sheet remains a summary, not a second photo gallery.
- `cup-polish-1` versions the changed CSS, entrypoints and every import of the changed archive renderer. The portal, administration, scored rounds, Supabase client, database, notifications and authentication are unchanged.
- The disposable skills check now reads one browser snapshot of the confirmed contest, event, edition and revision, with one correction form and no editor. Independent database checks remain. The only deployment workflow change pins [actions/deploy-pages v5.0.1](https://github.com/actions/deploy-pages/releases/tag/v5.0.1) to its full Node 24 commit.

## Continue from a clean checkout

Use Node 22 or later, npm, Git, GitHub CLI and Chrome. Substitute the PR’s verified head for `TESTED_HEAD` if the branch was removed. Do not switch a checkout containing other work.

```sh
gh pr list -R Herefordcup/herefordcup.github.io --state all --head feat/cup-mobile-polish --json number,headRefOid,baseRefOid,mergeCommit,url
git fetch origin
git switch --detach "$TESTED_HEAD"
npm ci --include=dev --ignore-scripts
node --test test/pinehurst-browser.test.js test/public-booking-itinerary-browser.test.js test/legacy.test.js test/2027-release-graph.test.js test/skills-outcome-browser.test.js test/deployment-workflow.test.js
npm test
npx -y deno@2.9.6 test --node-modules-dir=auto supabase/functions/_shared/
npx -y deno@2.9.6 check --node-modules-dir=auto supabase/functions/process-notifications/index.ts supabase/functions/twilio-webhooks/index.ts
```

Review [disposable CI](../../.github/workflows/disposable-e2e.yml) on the exact head: require authenticated smoke, all four dependent browser journeys and teardown. Do not submit picks, new accounts, corrections or email to production. Verify failure, delayed responses and clock changes only in isolated browser fixtures.

## Release boundary

No migrations, new services or credential changes. The existing production environment uses `SUPABASE_PROJECT_ID`, `SUPABASE_MIGRATION_HISTORY_READY`, `SUPABASE_ACCESS_TOKEN` and `NOTIFICATION_WORKER_SECRET`. No values belong in a handoff. Only an authorized merge to protected `main` triggers [production](../../.github/workflows/production.yml), including the existing migration-history and function checks before Pages. No manual production dispatch.

```sh
gh pr view "$PR" -R Herefordcup/herefordcup.github.io --json headRefOid,baseRefOid,state,mergedAt,mergeCommit
gh run list -R Herefordcup/herefordcup.github.io --workflow production.yml --event push --commit "$MERGE_SHA"
gh run view "$RUN_ID" -R Herefordcup/herefordcup.github.io --json headSha,status,conclusion,jobs,url
```

Neither a local pass nor a PR proves publication. Verify the merge tree, production run, Pages package and served entrypoints with their versioned dependencies. In signed-out Chrome, test phone and desktop, both sign-in gates, all four itinerary dates, timer movement, score refresh and each archive view. Check zero photo signing until Photos, keyboard switching, full-view close and stale-year isolation. Never log signed URLs. A production login or write is not part of these checks. If necessary, revert through another reviewed PR with fresh asset versions, preserving the protected workflow and tournament data.
