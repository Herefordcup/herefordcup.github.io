# Hereford Cup · Pinehurst weekend

Branch `fix/pinehurst-game-day` builds on [the Pinehurst desktop banner in PR #81](https://github.com/Herefordcup/herefordcup.github.io/pull/81). Keep its picture sources, ultrawide crop and `cup-home.css?v=cup-desktop-1`; the homepage entry script uses `cup-weekend-2`. Resolve the PR number and exact tested head using the commands below. Deploying site changes is not consent to activate a tournament, change the roster or run a live email test.

## What changes

- [Home](https://herefordcup.github.io/): use the uncapped page grid and a second crop of the same desktop landscape behind the title. The phone image sources, artwork, countdown, schedule and mobile layout are unchanged. Compare the invitation and day view at 390, 1440, 2345 and 3440 CSS pixels. Check one image request on a cold load, the sun, the flag, the two outer edges and text alignment.
- [068](../../supabase/migrations/068_daily_schedule.sql) · [email](../notification-setup.md): only the exact Pinehurst trip switches to one reminder per Eastern date scheduled at 6 PM the evening before. Claim uses current assignments, the published pair slots, discrete optional tee times and group plans. Schedule updates remain separate. A changed match goes to assigned active players, not all golfers. A cancelled match uses its assignments at cancellation, including before a delete cascade. Draft welcomes, captain rosters and administrator approval settings are unchanged. No new sender, login, trigger installation or scheduled service. See **More → Notifications** in the portal. Never run the production worker as a test.
- [069](../../supabase/migrations/069_friday_pair_matchups.sql) · In [Cup](https://herefordcup.github.io/portal.html) and the public itinerary, display a published Friday pair card once per official tee slot. Public pairings remain withheld in preseason. Each nine still pays only through the existing competition summary. No new score rows or change to the Friday sheet. Cup list details have separate, wrapping lines.
- [070](../../supabase/migrations/070_tournament_activation.sql) · [Admin](https://herefordcup.github.io/admin.html) → **Tournament tools** or **Needs attention**. **Publish pairings and standings** takes the selected edition from preseason to open. **Mark tournament live** is a separate confirmation. Check the edition, saved schedule, names and pairings before publication. Neither operation is a test or a deployment step. Direct status updates by a browser are no longer permitted. Completion and archive still use the separate existing Finish workflow.
- [071](../../supabase/migrations/071_cup_side_pickups.sql) · [Play](https://herefordcup.github.io/portal.html): on a tee-bound 2027 Singles or Best Ball card, once both sides have saved a contiguous, winning prefix of a nine, an assigned player may explicitly **Pick up remaining holes**. Refresh scores if the opponent saved last. Confirm only if nobody needs those hole scores. This locks the remaining holes on **both** sides. There is no individual partner omission, automatic concession or fabricated stroke. A player can keep entering real scores instead. Nines still settle through the match finalizer, and incomplete individual rounds do not enter Stats. Corrections require an existing score, an authorized reason and a result consistent with a confirmed pickup.

## Checks before publication

- Rehearse two rapid changes to one tee time, a cancellation followed by reinstatement, and cancellation then removal of a meal. Check recipients and the current time at handoff, not just the number of jobs. Give one golfer only the back nine of a mixed Singles / Best Ball card and check their schedule omits Singles.
- With a scorer and another active golfer outside the squad, verify PostgREST returns `cup_texas_started` on the existing `matches` read: false just after tee selection, true after the first score. The observer must not see the underlying entries. Compare Cup with the public list on an open edition.
- Check two organizers advancing same-year editions sharing an active golfer. Independent database sessions must not leave the golfer with tied priorities. The refused transition returns `HC070`. Do not use production to simulate concurrent changes.
- In rotating Singles, if one group picks up a nine, confirm the unaffected golfer who played 18 still has one outing. The segment read exposes `cup_pickup_confirmed`, not who confirmed it. Switch to Cup during a final pickup and check the points and any enabled recap without reloading.

## Reproduce and release

Use Git, Node 22+, npm, Chrome, and the existing GitHub CLI from a separate worktree. For a local candidate use its own verified directory; after an authorized push check the remote head before accepting any hosted results.

```sh
repo=Herefordcup/herefordcup.github.io
branch=fix/pinehurst-game-day
gh pr list -R "$repo" --state all --head "$branch" --json number,url,headRefOid,baseRefOid,state,mergeCommit
git fetch origin "$branch"
git switch --detach "$TESTED_HEAD"
npm ci --include=dev --ignore-scripts
node --test --test-concurrency=2 test/pinehurst-weekend-upgrade.test.js test/daily-schedule-db.test.js test/email-only-portal-browser.test.js test/friday-pair-list-db.test.js test/friday-pair-list-browser.test.js test/admin-activation-db.test.js test/admin-activation-browser.test.js test/cup-side-pickup-db.test.js test/cup-side-pickup-browser.test.js test/singles-outing-stats.test.js test/pinehurst-browser.test.js test/2027-release-graph.test.js test/deployment-workflow.test.js
npm test
npx -y deno@2.9.6 test --node-modules-dir=auto supabase/functions/_shared/
npx -y deno@2.9.6 check --node-modules-dir=auto supabase/functions/process-notifications/index.ts supabase/functions/twilio-webhooks/index.ts
gh run list -R "$repo" --workflow disposable-e2e.yml --commit "$TESTED_HEAD" --event pull_request
```

Local tests exercise in-memory PGlite, synthetic roles and Chrome with a replacement data transport. They do not prove live authentication, concurrent database sessions, Supabase PostgREST embeds or inbox delivery. Require the [disposable workflow](../../.github/workflows/disposable-e2e.yml), including cleanup, on the reviewed revision. Use only synthetic accounts for writes. Do not weaken release checks to work around an unconfigured service.

Only an authorized protected main merge runs [production](../../.github/workflows/production.yml). Preflight the production project, history through 067, outstanding schedule deliveries and nonidentifying counts of rosters, picks and results. Existing environment names: `SUPABASE_PROJECT_ID`, `SUPABASE_MIGRATION_HISTORY_READY`, `SUPABASE_ACCESS_TOKEN`, `NOTIFICATION_WORKER_SECRET`. Verify exact 001–071 migration history, functions, deployment and served module/CSS keys `cup-weekend-2`, including the lazy scorecard. Read back unchanged real tournament status, roster, scores and other notification classes. Only future Pinehurst reminders are intentionally consolidated. If the notification queue is busy, the migration refuses the lock rather than interrupting the worker. Verify what committed before retrying. Fix forward, never restore old jobs or remove a pickup just to roll back a page.
