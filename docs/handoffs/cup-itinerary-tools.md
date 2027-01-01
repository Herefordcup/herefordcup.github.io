# Hereford Cup · game day, directions and day sharing

**Source:** [Herefordcup/herefordcup.github.io](https://github.com/Herefordcup/herefordcup.github.io), branch `feat/cup-itinerary-tools`, based on [the mobile and archive release](https://github.com/Herefordcup/herefordcup.github.io/commit/5c78daed13b60cc29461468d1b03d7979b187895). [PR #79](https://github.com/Herefordcup/herefordcup.github.io/pull/79)’s **Hermes continuation** identifies the tested commit. Use the commands below for the PR number, current head and merge state. This is a candidate handoff, not a production receipt.

## Player experience and boundaries

- On [Home](https://herefordcup.github.io/), `src/invitation.js` uses the existing Eastern trip clock. Show both the next activity and next golf start when they differ. For example, after Saturday’s morning window, Long drive competition precedes The Cradle. Do not duplicate a tee time, invent a next round, or make the hero follow a manually viewed itinerary date. Thursday remains optional and Friday is Day 1.
- `src/app.js` accepts one published date, e.g. `/?day=2027-03-19#itinerary`. Tabs replace the selected date; Today’s itinerary clears the override. Undated, invalid, duplicate or absent dates use the ordinary schedule. Preserve `#matches`, `#itinerary`, `#leaderboard` and `#legacy`. `src/itinerary-tools.js` constructs a fresh public link for both Home and the [player itinerary](https://herefordcup.github.io/portal.html). Use the device share sheet, clipboard or a selectable link; cancelling the share sheet is not permission to copy. Do not put the portal URL, private notes, player names, bookings or personal starts in the day link.
- Directions is a [Google Maps directions URL](https://developers.google.com/maps/documentation/urls/get-started#directions-action), not an embedded map or location request. The Pinehurst 2027 allowlist uses [Tobacco Road’s separate entrances](https://tobaccoroadgolf.com/need-to-know/), the [main clubhouse and No. 10 pro shop at Sandmines](https://www.pinehurst.com/activities/shopping/), [The Deuce](https://www.pinehurst.com/dining/the-deuce/) and [Pinehurst Brewing Company](https://www.pinehurstbrewing.com/faq). These are arrival locations, not confirmed reservations. No map for a generic dinner, unspecified Long Drive location or shuttle pickup. Check the venue source before adding a new destination.
- Both itineraries expose one **Share** button per day and only **Directions** at a mapped activity. Individual tee slots and group windows remain read-only. No export, calendar integration or lookup of personal tee assignments. The organizer’s existing email reminders are unchanged.
- Entry modules and `cup-home.css` use `cup-day-links-1`. Both entrypoints load `itinerary-tee-times.css?v=cup-day-links-2`. Member clock columns grow for wider fallback fonts; check that `10:12–10:48 AM` stays together at 320px with and without web fonts. The data client, trip clock, artwork, event rows, match/score writes, authentication, archive, notifications and deployment workflows are unchanged. No migration, new service, key, runtime package or scheduled task is required.

## Continue from a clean checkout

Use Node 22+, npm, Chrome, Git and the authenticated GitHub CLI in a separate checkout. Take `TESTED_HEAD` from the matching PR and compare it with its continuation note before testing.

```sh
REPO=Herefordcup/herefordcup.github.io
gh pr list -R "$REPO" --state all --head feat/cup-itinerary-tools --json number,url,baseRefOid,headRefOid,mergeCommit,state
git fetch origin
git switch --detach "$TESTED_HEAD"
npm ci --include=dev --ignore-scripts
node --test --test-concurrency=3 test/pinehurst-browser.test.js test/member-itinerary-browser.test.js test/public-booking-itinerary-browser.test.js test/cup-matchups-browser.test.js test/trip-clock.test.js test/2027-release-graph.test.js test/organizer-release-assets.test.js test/weekend-release-assets.test.js
npm test
npx -y deno@2.9.6 test --node-modules-dir=auto supabase/functions/_shared/
npx -y deno@2.9.6 check --node-modules-dir=auto supabase/functions/process-notifications/index.ts supabase/functions/twilio-webhooks/index.ts
gh run list -R "$REPO" --event pull_request --workflow disposable-e2e.yml --commit "$TESTED_HEAD"
```

Chrome tests isolate the clock and transport. Check a shared Friday link in a fresh tab during a Saturday rehearsal, then return to Today. Check small phones, landscape and desktop; verify Eastern times even outside that time zone. Test all Thursday start times and the weekend windows, sharing and copy fallbacks, and the absence of extra actions on mapped and unmapped events. Inspect the Google Maps destination without initiating navigation. Do not send a test message. Physical phone app handling depends on the receiving device. Validate signed-in scoring and teardown separately via [disposable CI](../../.github/workflows/disposable-e2e.yml), including smoke and all four dependent journeys.

## Release

Only an authorized merge to protected `main` triggers [production](../../.github/workflows/production.yml). Existing production environment names include `SUPABASE_PROJECT_ID`, `SUPABASE_MIGRATION_HISTORY_READY`, `SUPABASE_ACCESS_TOKEN` and `NOTIFICATION_WORKER_SECRET`; never put their values in a handoff. No production writes or user account tests are part of this change.

```sh
gh pr view "$PR" -R "$REPO" --json state,mergedAt,mergeCommit,headRefOid,baseRefOid
gh run list -R "$REPO" --event push --workflow production.yml --branch main --commit "$MERGE_SHA"
gh run view "$RUN_ID" -R "$REPO" --json headSha,conclusion,status,jobs,url
```

The PR itself does not establish deployment. Match the reviewed tree and base, the separate production tests and migration/function checks, the Pages package and served versioned assets. Verify signed-out Home, the shared URL, day controls, directions, player and administrator gates, and Past Trips on phone and desktop. Revert only through a reviewed PR with fresh cache keys; no schedule rollback is needed.
