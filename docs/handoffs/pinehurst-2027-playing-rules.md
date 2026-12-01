# Pinehurst 2027 playing rules

These settings apply to the Hereford Cup edition identified by **both** `slug = 'hereford-cup-2027'` and `edition_year = 2027`. A different event in 2027 is not a match. The rules govern competition, not anyone’s standalone scorecard or the underlying course catalog.

## What to enter

| Event | Decision |
| --- | --- |
| Head-to-head | One point for each nine of each match; a tied nine gives ½ point to each side. The total depends on the number of matches played, not a fixed race-to figure. |
| Friday morning, No. 3 Texas | Play White tees. Each golfer in a foursome must contribute at least four selected tee shots; more than four is allowed. Enter one shared gross per hole and identify whose tee shot was used. Three under net par earns the squad three points; even par or worse earns zero, not a deduction. |
| Friday afternoon, No. 4 paired scramble | Both pairs play the same White tee. Play one point per nine and split ties. Do not apply the Texas points-against-par formula to this card. |
| Best Ball and Singles | No Blue tee boxes, even if both sides agree. Confirm the eligible tee actually being played; there is no blanket White requirement for Saturday and Sunday. Best Ball is 90%; Singles is 100%. For each nine calculate playing allowances relative to the lowest in that matchup, using the course's 18-hole stroke indexes. In Singles change opponents at the turn and recalculate. No receiving player gets more than one handicap stroke on a hole. A personal net score is not a head-to-head result. |
| The Cradle and Long Drive | After the event, choose its winner by name and record the Cup points for that player’s side. The usual awards are 1 for the winner and ½ apiece for optional second and third; the organizer can change each amount. No schedule, qualifier, or player scorecard is required. If Long Drive does not happen, leave it blank. A previously started contest can still be explicitly closed without points. See [skills results](skills-contests.md). |

“Blue” in the tee rule means a tee box, not the Blue Cup team. The Blue side, team assignment, and the course catalog remain intact. Picking a course, viewing a preview, navigating to a contest, or installing a migration must not publish tee times, enter scores, start a contest, or create points.

Texas scoring is the current working rule, not a permanent decision. The organizer confirmed that net −3 earns 3 points and may revisit the formula. Until then, keep the existing zero floor rather than deducting points for a team that finishes over par.

## Why the handicap change matters

On a synthetic front nine the lower-handicap golfer made 4 and the opponent with a playing handicap 20 higher made 5 on every hole. Without the cap, indexes 1 and 2 gave the opponent two strokes and the recorded result was a 2 & 1 win. Under the 2027 rule all nine holes halve: ½ point each. This is a match adjustment; it must not change either player's gross entries or standalone net handicap. Test both sides of the calculation, the opponent change, mathematical closure, organizer corrections and recap against the official stored result.

## Release and verification

- Base: the deployed PR #63 merge, `62906ef9c635e52053b8a473d60209fdfdea193c`. Forward-only migrations follow 048. Keep existing publications, their source IDs, audit and timestamps; do not run a retroactive standings update or erase a prior confirmed decision to fit the new rules.
- `049` identifies the edition by slug and year. `050` stamps new or explicitly rebuilt net match segments with `match_stroke_cap = 1`; the official scorer and factual recap use that stored value, including after an audited correction. `051` validates new tee and scoring choices at Friday publication, shared-card setup and assigned-round creation. `052` enforces counted podiums and puts the confirmed rules in More → Rules.
- Existing cards retain their original contract. Opening or renaming an older plan is not consent to change its scoring. Before play, review any plan created before this release rather than assuming it acquired the new cap. An already published Friday sheet, a saved score, an award or a generated archive is never rewritten by this update.
- Install with `npm ci --include=dev --ignore-scripts`. For the complete local suite run `npm test -- --test-concurrency=2`. Use the checked-in migrations and the in-memory fixture for new rule behavior and for a populated 048 upgrade. Compare individual round values, native team scores, immutable archive rows and actual Cup allocations, not just totals.
- For hosted acceptance use the repository's disposable workflows on the exact feature commit. Smoke, competition/archive, Friday handoff and the four-player scenario matrix belong on throwaway databases. Do not point the fixtures at a live Supabase project. The run URL and exact head in the PR are the release receipts, not an earlier baseline or a skipped draft check.
- Update the browser asset token for the changed entry points and their imported modules together. Deploy only through the usual reviewed `main` workflow: test, migrate and verify history, then build and publish Pages. An organizer still publishes the real Friday sheet and confirms actual placings separately.
