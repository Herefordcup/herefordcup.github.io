# Competition browser QA: 2027

The default `@competition` test is a **landing smoke**, not a scoring or archive test. It belongs in the existing `--grep-invert @scramble` step, after migration and the ordinary smoke seed. It is not in the Texas phase or the four-player matrix. Do not tag it `@scramble`, parallelize the journey, or reset the database between steps.

## Run and interpret

```sh
npm ci --include=dev --ignore-scripts
node --test test/competition-fixture*.test.js test/2027-hosted-contract.test.js test/friday-handoff-runner.test.js
npm run test:e2e -- --list --reporter=line e2e/competition-tools.spec.mjs
```

The Node checks include real migrated PGlite constraints, enrollment triggers, scoped cleanup and a baseline Singles archive readback. The browser contracts use locally installed Chrome to check roster readbacks and the Friday editor; their in-memory transport is not GoTrue or PostgREST. `--list` does not launch a browser or create data. The detached baseline `129faf650e3a02449c30b28757f20789746f170e` does not contain the new controls: only run the following command on the **integrated** candidate.

Use the temporary project, local connection export and Chromium setup from [the disposable workflow](../../.github/workflows/disposable-e2e.yml). The fixture requires `E2E_SUPABASE_URL`, `E2E_SUPABASE_PUBLISHABLE_KEY`, `E2E_SERVICE_ROLE_KEY`, and the run-generated, masked `E2E_USER_PASSWORD`. It does not use `E2E_USER_EMAIL` or the seeded smoke administrator. The runner serves the candidate at `http://127.0.0.1:4173`; data and Auth must be on loopback port 54321. Browser requests outside these two origins are blocked except unauthenticated GETs for the app's real `esm.sh` SDK modules. Do not substitute static serving with the repository's normal browser config.

```sh
npm run test:e2e -- e2e/competition-tools.spec.mjs --grep @competition --workers=1 --retries=0
```

## One journey, five identities

`withCompetitionFixture(use)` creates a run-unique tournament, then removes only its owned fixture in `finally`, including after a partial seed or failed assertion. Auth and PostgREST requests are made from Node through the repository's loopback gate; service credentials never enter a browser. Do not print the fixture, record storage state, or attach IDs, email addresses, traces, video or screenshots to reports.

- **Organizer:** one global admin. Its tournament membership is deliberately `pending/player`; it can enter Admin by global authority but cannot be a fifth draft candidate. No existing organizer is reused.
- **Players:** four active ordinary `player` memberships with `team = null`. `captains.blue` and `captains.white` are nominees, not privileges; `member` is a third player. Handicaps in `players` order are 8, 12, 4 and 16. The browser fixture `portals` supplies separately signed-in `organizer`, `blue`, `white`, and `member` pages. The fourth player is available as `competition.players[3]`.
- **Edition:** `2027 / live`. The member portal selects active memberships by edition and status; 2099 is not an interchangeable fixture. The three ordinary sessions each assert the owned tournament name. Null tournament dates keep this private fixture out of the public preview. An existing live tournament is a hard preflight failure; never close someone else's fixture to get past it.
- **Course:** an owned active course and men's 72.0/113 tee, par/rating par 72, 6,300 yards; holes 1–18 are par four, 350 yards, with stroke index equal to hole number. All geometry and roles are read back before sign-in.
- **Controls:** sign in with the real portal form; use its Admin link and the organizer menus to reach and reload `admin.html?tool=draft`, `?tool=pairs`, and `?tool=skills`. Each must reveal its `[data-competition-admin]` panel. An ordinary member opens Cup and sees **Team Rosters** with a loaded **0 players** on each side before setup. The canonical rules journey checks the empty and populated rosters under the visible Blue and White scores; the generic landing fixture does not show the Cup scoreboard. No draft disclosure, picker or Admin link is visible. **Skills Contests** still opens in Cup and **2v2 Scramble** in Play. No picks, matches, scores or awards are prefilled.

### Extending it without competing for the archive

Use the existing test's `competition` and `portals` fixtures. Perform mutations through the released **captain-draft**, **pair-scramble** and **skills-contests** controls and their actual independent RPCs. Read from `competition.read` after each operation; the fixture intentionally exposes no service-role mutation/RPC helper.

| Readback | Scope |
| --- | --- |
| `tournament()`, `memberships()`, `profiles()` | Exact tournament or the five owned actor IDs |
| `course()`, `tee()`, `holes()` | Owned course/tee; holes ordered by number |
| `matches()` | Only the owned tournament |
| `tournamentRows(table, select, order?)` | GET with non-overridable `tournament_id = eq.<owned>`; use a feature's **real** root table and a qualified nested select for child records |
| `archive()` | `{edition, results}` via exact `source_tournament_id`, then that edition's ID; never just `edition_year`. Before publication returns `{edition: null, results: []}`. |

For the roster readback, use the observer’s signed-in `get_captain_draft` for the owned tournament. Compare each side’s visible count and names with its active `roster` rows; use `entries` only to identify captains still on that side. A selected teammate is not a captain: their Cup must still show no picker and their response must have `can_pick = false`. In the archive lane both nominees visit Cup on separate phones before setup, then revisit after the organizer starts the draft. In this disposable lane the organizer uses Team roster to preset three golfers Blue and one White. A member must see those sides before any picks exist. Starting the reviewed pool swaps the captain sides and leaves both other golfers unassigned until picked. After the last pick the fixture inspects one opted-in player welcome and two separate pending captain rosters; the opted-out player gets no delivery. It never runs the sender. The off-turn captain sees the turn but cannot pick; both actual captains must submit their own picks. Check the ordinary member’s Cup after their assignment and again after the last pick. The Friday lane also follows **View team rosters** from Home and verifies that **Build Friday pairings** opens the correct edition from both Admin and the organizer’s finished draft in Cup.

**Do not complete 2027 in the shared landing run.** The Texas journey later consumes the unique planned 2027 Past Trips edition. For the later draft → match → skills → archive journey, use a **separate fresh, serialized, disposable stack** after the shared stack has been destroyed. Do not run `seed.mjs` in that new stack. Export the same local-only credentials, use `competition.archiveLane` to gate only the mutation steps, and run:

```sh
E2E_COMPETITION_ARCHIVE_LANE=1 npm run test:e2e -- e2e/competition-tools.spec.mjs --grep @competition --workers=1 --retries=0
```

This mode runs the landing assertions and the complete weekend in `e2e/helpers/competition-journey.mjs`. It adds the fourth player's independent login and a signed-out spectator browser. Only this empty, standalone stack dates its tournament for public-scoreboard testing; dates stay null in the shared landing run. Two actual captains draft partners; four players post 32 shared scores (White wins 3 & 2 on net, back nine halved); an organizer confirms both three-place podiums. Member/public totals must equal the eight archived source rows at Blue 3, White 4, with no individual rounds or changes on archive replay. The `competition-archive` job runs only after the shared smoke job has finished and cleaned up, on a fresh hosted runner. Browser writes are not seeded; feature readbacks use the ordinary member's authenticated RPCs, not extra service privileges. Before writing it requires zero profiles, zero tournaments and an unclaimed, unresolved planned 2027 edition with no results. Its teardown retires only its own still-selectable tournament; a legitimately completed tournament and generated archive remain intact for readback. In this mode **the entire stack is the cleanup boundary**: always `supabase stop --workdir "$E2E_WORKDIR" --no-backup` and independently verify container and volume removal as in the disposable workflow. Do not delete/repoint a protected archive, reset a shared stack, or use a different year to make a run pass.
