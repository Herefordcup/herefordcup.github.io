# 2027 competition tools

## Scope and release boundaries

The new tools use the existing website and Supabase project. No paid integration, new service, simulator connection, mobile installation or third-party image processor is required. Installing the migrations must not create picks, matches, entries, awards, or change historical points. An organizer configures each tool in the intended tournament. The document’s sample players, scores, rooming and old lineup are not live inputs.

## Navigation

| Tool | Organizer | Signed-in member |
|---|---|---|
| Teams and captain draft | Admin → Players & teams → Captain draft | Cup → **Team Rosters** below the score. Named captains use the separate **Captain draft** disclosure during an open draft. |
| Pair Scramble | Admin → Rounds & pairings → 2v2 Scramble | Play → 2v2 Scramble |
| Long drive and Cradle | Admin → Tournament tools → Skills contests | Cup → Skills Contests |

Team Rosters shows current active Blue and White members, their counts and matching captain badges. Open Cup to see both sides; no draft has to exist. An ordinary member, including one already picked, does not see the draft controls. The organizer can include already-assigned golfers in the draft. Their presets stay visible until **Start draft**; then the captains take the selected sides and pool members wait for a pick. During the draft only the on-turn captain can confirm a pick. Picked golfers receive the team welcome; each captain receives their own final roster after the last pick, unless they’ve turned draft email off. After completion or early close, a verified organizer can still open **Build Friday pairings**.

Opening a tool does not sign up a golfer, start a competition, or award points. Backend RPCs, not browser-supplied role flags or IDs, determine who can read and write. Cup reads `get_captain_draft` for the selected tournament: `roster` supplies current membership, not the pick history or match pairings.

## Architecture

- `src/competition-hub.js` provides explicit, versioned lazy imports, scoped roster reads and validation of `get_competition_totals(target_tournament_id)`. A failed totals read is not zero points. The member Home adds confirmed extra points to the original score, without pretending that an individual round exists for a team score or a skills result.
- `src/admin-workspaces.js`, `src/admin.js`, `admin.html`, `src/portal.js`, `portal.html`, and `competition-tools.css` contain navigation, layout and completion readiness. Leaving a section keeps a form mounted; inactive tools do not require new reads on the home screen. The typed completion confirmation remains required and supplementary readiness is rechecked on submit.
- `043_captain_draft.sql`, `044_pair_scramble.sql`, `045_skills_contests.sql` and `046_competition_totals_archive.sql` are additive schema migrations with no seeded teams, scores or awards; never modify a previously released migration.
- Neither a documented scoring proposal nor a successful deployment is authority to choose real captains, change an existing lineup, settle a tie, or decide the Cradle awards. Confirm the settings before the first live event.

## Deferred scope

Optional player avatars are a separate final phase, after all three competition tools are complete and tested. This release does not change profile-picture handling or depend on any avatar work.

## Verification and release

On the integrated candidate, run `npm ci --include=dev --ignore-scripts`, `npm test` and `git diff --check`. Run the repository's existing `disposable-e2e.yml` and `qa-scenario-matrix.yml` workflows on the exact candidate SHA, using only loopback Supabase and synthetic identities. Confirm all intended migrations apply from fresh and from a populated 042 baseline, all three modules load in Chrome on phone and desktop, both sides' individual result allocations reconcile in public, member and Past Trips views, and the disposable database is removed. Do not treat public readback as proof of a real authenticated player write. The protected production workflow must verify remote migration history before building GitHub Pages; no production scoring or roster fixture is part of release verification.
