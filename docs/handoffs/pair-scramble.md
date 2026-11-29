# Paired 2v2 net Scramble

This format has two pairs and two match-play decisions. It does **not** create individual `rounds`/`scores`, a Texas session, or legacy `matches`/`match_segments` mirrors. Never run its scores through the Texas net-strokes-under-par formula. Migration `044_pair_scramble.sql` creates no events, awards or sample lineups.

## What the organizer confirms

- Configure one named match per playing group. Choose two distinct active Blue members and two distinct active White members in this tournament. The stored side keys are `cardinal` (Blue) and `silver` (White).
- Choose one rated men's/unisex tee on an active course, shared by all four. All 18 holes and a full permutation of stroke indexes 1–18 are required. The setup form suggests Pinehurst No. 4 when present and a unique eligible **White** tee on the chosen course when available. It never substitutes another tee. No individual choice, mixed tees or inferred rating.
- Pick the tie policy: **split** (½ each) or **no award** (0 each). There is no new-match default. Confirm the shared tee before saving; the server records the actor and time. Before play the organizer can revise an existing match without changing either nine's source ID. A stale plan cannot overwrite a newer revision.
- At confirmation the server snapshots the actual roster, names, handicap indexes, course/tee, rating category, rating, slope, rating par (falling back to tee par), hole pars and stroke indexes. For each player, `CH = index × slope / 113 + rating − rating_par`. Pair playing handicap is **35% of the lower unrounded CH + 15% of the higher unrounded CH**, rounded only once to the nearest integer (`floor(weighted + 0.5)`, consistent with the site's half-up convention). The database weights exact numerators before division. Printing and scoring use the same snapshot even if someone changes their profile or the catalog later.
- Lower pair plays off zero; higher pair receives the difference, in stroke-index order over **all 18** (not a fresh allowance on each nine). **Cap: at most one stroke per hole, 18 in total.** With a difference of 20, no hole receives a second stroke. With equal pair handicaps both play off zero. Worked example: at slope 113 and rating equal to rating par, indexes 4.2 and 20.2 produce `0.35 × 4.2 + 0.15 × 20.2 = 4.5` → **5**, not 4. Against a zero pair, that side gets a stroke on SI 1–5.

## Playing, settling and correcting

Both partners hit and choose their preferred shot. Either active assigned partner can post the pair's **one shared gross** (1–15) for the next hole of either unfinished nine. The first score locks the whole setup, even while the opposing score is missing; the server rechecks all four active team assignments before that first post. Thereafter every author must still be active and on the assigned side. Members can view both cards; ordinary members cannot correct, delete or post for opponents. Refresh or reopen the card to pick up a partner's submission. A visible, idle host also refreshes on focus and every 30 seconds; open/dirty editing is not interrupted.

Blue and White net are compared **per hole**, never by a nine's total strokes. A hole with only one submitted gross remains undecided. Front 1–9 and back 10–18 are independent one-point nines. The server settles a nine on the last hole or when the absolute lead exceeds the number remaining; dormie is not settled. No fictitious scores, concessions, tee-shot attribution, or target score are needed. A settled front does not close the back. A submitted result plus the organizer-confirmed policy is sufficient: there is no separate manual award button.

Organizers edit beside the submitted score, not by reconstructing a card. Corrections require the exact tournament, match, side, hole, row UUID, expected revision, replacement gross and reason. They preserve original submitter and entry time. In **one transaction** the server replays the affected nine in order to its first mathematical close and appends the original/new gross and nine result/points to `pair_scramble_audit`, with actor snapshot and monotonic sequence. A correction can reopen a nine; its Cup row disappears until it is settled again, with the **same ID**. Actual scores that now lie beyond an earlier clinch remain stored and display as outside the decision; they are not double-counted. Both sides can continue a reopened nine without overwriting existing scores.

Every mutation acquires the same `pg_advisory_xact_lock(hashtextextended(tournament_id::text,0))` used by archive completion and migration 042, locks/rechecks the exact parent and rejects non-active tournament status or **any** linked source edition. There are no direct client writes to matches, nines, shared scores, audit or views. Raw reads require active tournament access or global administrator capability; audit reads require a global or exact-tournament organizer. Anonymous users cannot read raw cards, audit, or either Cup view.

## Lazy host and RPC interface

Import `mount` from `src/pair-scramble.js?v=pair-scramble-1` only when the authenticated host is opened. `await mount(container, ctx)` returns a disposer. Aborting `ctx.signal` removes the owned DOM and cancels updates. The parent owns navigation, heading, CSS, combined standings/archive wrappers and cache-busting its entrypoints. Pass:

```js
{ client, tournament: {id, name, status}, userId, mode: 'admin' /* or 'member' */,
  players: [{id, name, team, role, handicap}], courses, signal, isVisible }
```

Player IDs are profile/user IDs. `courses` is course rows with `tees[].holes[]`; if an Admin catalog has compact tees, only the opened setup form fetches the selected course's missing geometry. Nothing imports or instantiates a second Supabase client. Key selectors: `[data-pair-status]`, `[data-pair-plan]`, `[name=match]`, `[data-pair-card="<match UUID>"]`, `[data-pair-entry]`, `[data-pair-hole="<n>"]`, `[data-pair-action=print]`, `[data-pair-action=edit-score][data-score-id]`, `[data-pair-edit="<score UUID>"]`, `[data-pair-history]`. The isolated print window contains `[data-pair-sheet]` and 18 `tr[data-hole]` with SI, par, both allocations and blank gross boxes; portal chrome and editor controls do not print.

| Authenticated RPC | Named parameters | Return |
| --- | --- | --- |
| `get_pair_scramble_cards` | `p_tournament_id` | JSON array scoped by RLS. Each card includes `roster`, `blue_handicap`, `white_handicap`, `my_side`, `read_only`, ordered `nines` and 18 `holes` including saved rows, strokes, net and winner. |
| `save_pair_scramble_match` | `p_tournament_id, p_match_id, p_expected_version, p_name, p_course_id, p_tee_id, p_blue, p_white, p_tie_rule, p_tee_confirmed` | Match UUID. Generate one UUID per new-form attempt; version `0` creates, saved `plan_version` edits. Each side is an array of two UUIDs in display order. |
| `submit_pair_scramble_gross` | `p_tournament_id, p_match_id, p_plan_version, p_side, p_hole, p_gross` | One persisted `pair_scramble_scores` row. No handicap, net, winner, actor, points or arbitrary side accepted as authority. |
| `correct_pair_scramble_gross` | `p_tournament_id, p_match_id, p_side, p_hole, p_score_id, p_expected_revision, p_gross, p_reason` | The same score ID, revision incremented. The UI distinguishes definite rejection, uncertain receipt, and confirmed write followed by unavailable readback. |

Correction history is an optional, paginated direct read of `pair_scramble_audit` restricted by `match_id`, newest `event_sequence` first. Role-checked SQL RPCs are the exclusive mutation surface. Neither private lock nor recompute helpers are executable by API roles.

## Combined Cup / archive contract

Both public-schema views have `security_invoker=true` and raw `SELECT` only for `authenticated`. Global public score wrappers must aggregate under their existing explicit tournament and publication rules; do not grant the views to `anon`.

- `pair_scramble_cup_events(tournament_id uuid, event_id uuid, finished boolean)`: one row for each actual configured match. `finished` is false until **both** nines are settled. No rows after install and no guessed schedule.
- `pair_scramble_cup_rows(tournament_id uuid, source_id uuid, display_order integer, event_name text, result_label text, blue_points numeric, white_points numeric)`: exactly one row per settled nine, including 0–0 when the organizer selected no award. `source_id` is the permanent nine UUID, not a result timestamp or an individual player ID. `event_name` identifies Front 9 or Back 9; `result_label` includes partners and human outcome (full names are preserved in both the card and the archive). The event and row views are complementary, not two feeds to sum. Use **only the rows** for points, and the events for completion readiness. Once archived the pair mutation paths cannot change either feed.

## Verification and release boundary

```sh
npm ci --include=dev --ignore-scripts
node --test test/pair-scramble-database.test.js test/pair-scramble-upgrade.test.js test/pair-scramble-browser.test.js
npm test
```

The database fixtures apply the actual migrations with `btree_gist` and `pgcrypto`, including a populated 042 upgrade and 044 replay beside a genuine finalized Texas squad. They execute the API grants as `authenticated`, verify the held 64-bit archive lock inside each mutation, and read back stable IDs, exact rows, scoring, point changes, privacy, and concurrent duplicate attempts. A shuffled SI fixture clinches **White on gross but Blue on net**. Real Chrome uses four separate ordinary-player contexts and the production component against those RPCs through a loopback-only test transport, not a hosted API. It verifies pre-play print/PDF, handoff/reload, Front Blue 3 & 2 / Back split, a keyed audited correction, and lost-reply recovery.

This isolated feature does not implement the parent's combined public/member totals or archive generator. Integrate 044 in the release migration list before enabling navigation. PGlite serializes its transactions; separate live PostgreSQL connections and real Supabase JWT/PostgREST/browser sign-in remain integration gates. No production configuration, writes or deployment are part of this handoff.
