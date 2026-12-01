# 2027 tournament Play: select your matchup

Organizers set up the competition. A golfer opens **Play**, sees their assigned matchups, and taps the one they are playing. A single assignment still requires a tap. Course, tee time, partners and opponents identify the match; they are not choices the golfer has to make. With no assignment, Play says so. It does not open a personal round or show other groups’ scorecards.

## What the organizer sets up

- Use **Admin → Rounds & pairings** to assign players, the format, each nine, the course and the eligible tee. For a new Best Ball or Singles match, confirm the tee on the match plan. An unknown Handicap Index is not a scratch index; resolve missing indexes in **Players & teams**.
- For an older, unplayed Singles or Best Ball card, open its match plan and choose **Set up side scoring**, then confirm the tee and save. Opening or renaming the match does not switch scoring modes. An already-started card keeps its original scoring and tees. If a golfer in that matchup still has no round, open the saved plan, review the missing golfers, choose a tee compatible with the played holes, and select **Finish tee setup**. This opens only their empty individual rounds; it does not change anyone’s posted strokes, handicaps, or points.
- If golfers will enter individual strokes on one nine and only hole winners on the other, create **two nine-hole plans**. Remove the other nine from the first plan before saving, then choose **New match plan** for the second. Admin won’t create either card automatically. On an existing mixed card, **Finish tee setup** can prepare the individual nine without changing the saved hole winners.
- If you leave a plan open to confirm a missing golfer’s index in **Players & teams**, return to that same plan. A confirmed zero counts; no round is created until you select **Finish tee setup**. Renaming a bound match does not overwrite a tee or lineup saved by another organizer.
- Friday’s tee sheet still publishes the actual Texas squads and paired Scramble cards. A saved Texas lineup awaiting its first tee can receive a course and tee in Admin without replacing its matches or changing its original drive minimum. Change only the venue in that case.
- Cradle and Long Drive placings are confirmed by the organizer. Neither an unplayed contest nor a practice round is a player matchup.

## What goes on a scorecard

| Format | Who enters what |
| --- | --- |
| Best Ball | One golfer on each playing side enters that side’s two individual gross scores for the hole. The app applies each golfer’s handicap and compares the lowest net score on each side. Partners do not need to sign in or confirm. |
| Singles | Each golfer enters their own gross score. The match plan determines the opponent and handicap allocation for that nine. |
| Texas Scramble | One member of that squad records its shared gross score and whose tee shot was used. No individual scorecards are manufactured. |
| 2v2 Scramble | One member of each pair records its shared gross score. The other partner does not enter a duplicate. |

A scoring partner belongs to the **same side of this matchup**, not just the same Cup team at another tee time. Another assigned partner can take over on a later hole. Opening Play, opening a matchup, or returning to the list does not save scores. Submitted scores stay locked to players; an organizer uses the existing audited correction control. The change is to entering scores, not to the [2027 points rules](pinehurst-2027-playing-rules.md).

## Release boundary

The change starts after migration 052. Do not assign new tees, create rounds or convert old published scorecards by bulk update. Previously saved personal rounds, official results, corrections, podiums and archives remain separate from this tournament landing screen. Use disposable accounts for acceptance; do not set up a real event to test a release.

From the repository root, install the locked dependencies with `npm ci --include=dev --ignore-scripts` and run `npm test -- --test-concurrency=2`. The disposable `matchups` browser journey uses two scorers at the same tee time; a different group on the same course must stay off their list. It records both sides’ individual strokes and checks who entered them. The last scorer and the other scorer must each see the net winner’s point on Home and Cup without reloading. The public standings and the result audit must agree that the nine paid out once. Recheck those phones after changing the tee on another scheduled match. Then let White win a separate hole-winner nine: both open portals and the public scoreboard must show 1–1, with no change to the original strokes or award. Check the exact PR head, all relevant browser jobs, and teardown; a skipped draft check is not release evidence.
