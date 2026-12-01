# Saturday skills contests — integration handoff

`045_skills_contests.sql` adds two opt-in competitions, `long_drive` and `cradle`. It seeds no contests or people. Opening an itinerary, recording an attempt or ranking qualifying scores never awards Cup points. The host links, combined totals and archive writer are separate integration work.

## Cup contract

Both views are `security_invoker` and allow only authorized reads of the underlying tournament. Always filter by the exact tournament ID.

| View | Columns | Meaning |
| --- | --- | --- |
| `public.skills_cup_events` | `tournament_id uuid, event_id uuid, finished boolean, no_cup_awards boolean` | One row per recorded contest (or a contest explicitly started with the earlier flow). `finished` is false only while running, including after an audited reopening. `no_cup_awards` is true only after explicit cancellation or confirmation of a non-counting podium; those decisions close the event without contributing award rows. An unplayed itinerary item never blocks publication. |
| `public.skills_cup_rows` | `tournament_id uuid, source_id uuid, display_order integer, event_name text, result_label text, blue_points numeric, white_points numeric` | One row per place **only** for a confirmed, counted podium. `source_id` is the permanent identity of the event/place, even if a correction changes its occupant. Long Drive uses orders 1–3; The Cradle uses 4–6. |

A confirmed zero-value place is real: it has a source ID, label and two explicit zeros. An unknown or withdrawn podium, a non-counting podium and a contest ended without a podium emit **no award rows**. Never invent a match/round/segment/hole to represent a skills award. The result label includes the confirmed place, display name and frozen Blue/White side, so a zero-point place retains attribution. A later roster edit cannot reassign its points.

The archive transaction should take the existing tournament advisory lock, reject any `finished=false` row for that tournament, and use the exact six-column award data plus its tournament ID for generation and reconciliation. Use `source_id` for provenance, `display_order` for presentation. Do not copy private organizer history. The supplied views are **not** an anonymous roster feed; public aggregates belong in the integrator's narrowly projected standings/archives.

## Current 2027 organizer workflow

1. Open **Admin → Tournament tools → Skills contests** or `admin.html?tool=skills`. Choose **Long Drive** or **The Cradle** after it happens. Nothing needs to be scheduled or started.
2. Select the **winner** by roster name and enter the **Cup points**. The winner starts at 1 point, but the organizer can change it. Second and third are optional; add them only if awarded. Their suggested points are 0.5 each. A blank place earns nothing. A zero-point result still records the winner.
3. Select **Save result**. Each listed golfer’s award goes to their Cup team. Members read the result in **Cup → Skills contests**; there is no skills scorecard in Play. If a contest was not played, leave it blank.

No qualifying entry, yardage, strokes, tee time or decision note is needed to post a new result. An older running contest can use the same form without losing its recorded entries. Correct a confirmed result using the explicit **Reopen for correction** action with a reason before saving the corrected awards. Completed and published trips are read-only.

If a save is interrupted, use **Refresh results** rather than tapping Save again. From a bookmarked contest the refresh verifies that same record and organizer. If the result was recorded, review the saved award. If there was no acknowledgement and the verified record is unchanged, review the draft before choosing whether to save. On the member Cup page, **Refresh results** or returning to the open Skills section also updates the team score; a withdrawn result no longer appears as confirmed.

The `057_skills_outcome_entry.sql` migration adds `record_skills_outcome(target_tournament_id, contest_kind, target_event_id, expected_revision, podium_players, place_points)` and the `outcome_entry` flag to the skills read. The new form posts one result, then verifies it from the saved tournament/contest before displaying success. A new event has no expected ID or revision; an existing running event must match both. The existing per-place ledger remains the single source for standings and archive. `058_skills_outcome_rule_copy.sql` revises only untouched stock member guidance on an editable 2027 edition, not old results or organizer-written rules.

For this change, install with `npm ci --include=dev --ignore-scripts`, run `node --test test/skills-outcome*.test.js` and `node --test test/admin-checklist-routing-browser.test.js`, then `npm test`. Use only the repository’s disposable Supabase workflows for authenticated write tests. Production publishes through the reviewed `main` workflow after verifying migrations.

## Earlier editions and pre-057 operator flow

1. Start the selected contest. Long Drive and The Cradle can each be started once per tournament. A second start is a read of the same event.
2. Record up to three Long Drive attempts per player in qualifying or a knockout round; an `X` counts as an attempt. A separate tie-break may be recorded. Enter one entrant and stage at a time. Qualifying has competition ranks (ties shown as `T1`, etc.), **not** automatic placings. Long Drive accepts comma-separated yards and `X` for an actual miss: `X, 242.5, 251`. All misses is “No qualifying distance”; an absent row means unentered. The Cradle takes one seven-hole gross total, lowest first. Later stages are elimination/knockout, final and tie-break/chip-off. Store measured attempts or actual stage outcomes, not simulated shots or a guessed bracket. An entrant must qualify before later-stage entry. Replacing/removing an existing row requires a private correction reason; withdraw later stages before removing the qualifier.
3. Choose 1st, 2nd and 3rd explicitly. All three must be distinct, eligible active tournament entrants. A counted podium also requires three assigned Cup sides. Choose whether it counts, all three values, and explain the placings and any tie decision. There is **no default**. Long Drive offers `1 / 0.5 / 0.5` or custom. The Cradle offers `1.5 / 1 / 0.5`, `1 / 0.5 / 0.5` or custom. An explicit non-counting choice uses `0 / 0 / 0`. Custom values accept 0–1000 in half-point steps; blanks are never zeros. A contest with no podium can be explicitly ended at `0 / 0 / 0` with a reason.
4. Before tournament publication, **Reopen for correction** withdraws the whole decision and all its Cup points atomically. An organizer may explicitly copy a withdrawn podium for review; a new decision note and confirmation are still required. Previous snapshots remain in the private audit. After completion, archive, or the creation of a source-linked Legacy edition, every mutation is refused, including exact retries.

## RPCs

Named PostgREST arguments; omit no fields. An unused entry field is SQL `null`. Every call includes `target_tournament_id`. `get_skills_contests` is the only module read: one revision-consistent sheet, no client joins to profiles/memberships.

| Function | Additional parameters | Result |
| --- | --- | --- |
| `get_skills_contests` | none | `{tournament_id, outcome_entry, editable, contests:[{id,kind,state,revision,counts_for_cup,decision_note,entries,podium,…}]}`. Only organizers receive `history` (last 12 actions) and `previous_decision`. |
| `record_skills_outcome` | `contest_kind`, `target_event_id`, `expected_revision`, `podium_players`, `place_points` | `{event_id, revision}`. Save a winner and any explicitly awarded additional places from the 2027 roster. Use `null` ID and revision only for a new contest. |
| `start_skills_contest` | `contest_kind text` | Event UUID. |
| `save_skills_entry` | `target_event_id uuid, expected_revision integer, target_player_id uuid, target_stage text, drive_attempts numeric[], qualifying_strokes integer, result_note text, change_reason text` | New revision. Stages: `qualifying`, `elimination`, `final`, `tiebreak`. `null` elements in a nonempty drives array are misses. |
| `remove_skills_entry` | `target_event_id, expected_revision, target_player_id, target_stage, change_reason` | New revision; the exact existing entry is audited before removal. |
| `confirm_skills_podium` | `target_event_id, expected_revision, podium_players uuid[], counts_for_cup boolean, place_points numeric[], decision_note text` | New revision. `podium_players` and `place_points` use 1st/2nd/3rd order. |
| `end_skills_without_points` | `target_event_id, expected_revision, place_points numeric[], decision_note text` | New revision; requires exactly `[0,0,0]`. |
| `reopen_skills_contest` | `target_event_id, expected_revision, change_reason text` | New running revision. |

All writes share `pg_advisory_xact_lock(hashtextextended(target_tournament_id::text,0))` with archive/042, lock the tournament before the event, and authorize the target tournament administrator (or global administrator) server-side. Confirmation locks the three active membership/profile rows and snapshots names/sides there. Stored amounts are integer half-points; views expose ordinary numeric Cup points. Exact retransmission of the just-confirmed podium or no-points closure is a read-only replay. Any different stale payload fails. Browser roles cannot directly mutate the four relations, audit, views or private helpers. `skills_contest_audit` records one revision per change, server actor, reason, timestamp and before/after facts.

## Mounting and selectors

Import `mount` from `src/skills-contests.js` using the host release's cache token. Call **after** the selected panel becomes visible, inside an empty container outside any form:

```js
await mount(container, { client, tournament, userId, mode, players, courses, signal, isVisible });
```

`players` is the host's active `{id,name,team}` roster; `team` is `cardinal`, `silver` or `null`. The SQL read determines editability as well as `mode === 'admin'`. Abort when switching tournament/user or discarding a mount. Only one contest is shown at a time; the member picker only includes registered contests. The module uses native labelled controls, disclosures, text nodes, a live status and 44px touch targets. Each mutation re-reads the exact tournament and verifies the returned event/revision and submitted facts (or explicitly shows a newer revision). An uncertain save or failed readback locks editing until **Refresh results** succeeds.

- `[name=contest_kind]` and **Refresh results**. On the canonical 2027 edition, `form[data-skills=outcome]` exposes `place_1` / `points_1` for the winner, optional places 2–3, and **Save result**. On the earlier flow, the separate **Start Long Drive** / **Start The Cradle** buttons remain.
- `form[data-skills=entry]`: `[name=stage]`, `[name=entrant]`, `[name=drive_attempts]`, `[name=qualifying_strokes]`, `[name=result_note]`, `[name=change_reason]`.
- `form[data-skills=podium]`: `place_1`–`place_3`, `cup_choice`, `point_preset`, `points_1`–`points_3`, `decision_note`; button **Confirm podium**. Optional **Use previous podium for review** never confirms.
- `form[data-skills=end]`, `form[data-skills=reopen]`; `[data-skills=board]`, `[data-skills=official]`, `[role=status]`. No mutation forms are mounted for members or frozen tournaments.

## Local verification and boundaries

Base: `129faf650e3a02449c30b28757f20789746f170e`. Install with `npm ci --include=dev --ignore-scripts`. With local Google Chrome available:

```sh
node --test --test-reporter=spec test/skills-contests*.test.js
npm test -- --test-concurrency=2 --test-reporter=spec
```

The database tests run verbatim migrations in in-memory PGlite, including a populated 042 upgrade and replay of 045. They verify exact award IDs, labels, amounts and combined totals; current membership, side/name snapshots, grants, RLS, stale/repeated decisions, audit history, the actual held lock, and all mutation paths against a generated archive even after tournament status regresses to live. Chrome tests drive the portable module at 320/390px through a loopback-only Supabase-shaped adapter that binds actual named SQL arguments under the fixture user's `authenticated` role. They independently read the stored awards; there is no mock standings response.

Local focused receipt: **18/18** (11 database, 7 Chrome). Integration action: the base's `test/deployment-workflow.test.js:78` hard-codes an inventory ending at `042`. The isolated feature worktree intentionally adds `045` without editing that shared test. Update the inventory to the actual combined chain and rerun the full suite in the integration tree; do not weaken the exact-history checks.

Not a hosted Supabase/Auth/PostgREST, parallel-connection lock stress, or production run. No simulator, vendor, seeded production players, external writes, host navigation edits, totals or archive changes. The parent owns the combined migration chain, full-page authenticated UI, published archive arithmetic and release gates.
