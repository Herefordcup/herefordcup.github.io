# Organizer unfinished items

`attention` is a read-only Admin tool for one tournament. It links to the existing editors; it does not enter a player's score, confirm a podium, publish a tee sheet, or finalize anything. A future itinerary item, a match plan, an empty round and a selected Texas tee are not evidence of play.

## Host and links

Lazy-load `src/organizer-attention.js?v=weekend-flow-1`, link `organizer-attention.css?v=weekend-flow-1`, and call `await mount(container, {client, tournament:{id}, userId, mode:'admin', signal, isVisible})` in `[data-competition-slot="attention"]`. No `players`, `courses`, roster prefetch, or second client is needed. Abort the mount on identity/edition change. The parent owns Admin navigation, validating the URL edition and selecting/focusing the exact record at each destination.

| Item | Exact relative `href` | Inclusion rule |
| --- | --- | --- |
| Handicap not entered | `admin.html?tool=roster&edition=UUID&member=USER_UUID` | Active membership in this edition, profile still needs an index. Name is display text only. |
| Unfinished pair nine | `admin.html?tool=pairs&edition=UUID&pair=PAIR_MATCH_UUID&nine=1` (or `2`) | Started card, unsettled nine, and a recorded gross on this nine **or** the other nine is already settled. One side posting the first hole counts even when zero holes are decided. The untouched last nine is labeled as not yet scored. A future untouched card is omitted. |
| Open scorecard | `admin.html?tool=scorecards&edition=UUID&match=MATCH_UUID` | Nonfinal, noncancelled match with a recorded individual score, hole outcome, or shared Texas score. For Texas use the underlying match ID, **not** the session or squad ID. |
| Running contest | `admin.html?tool=skills&edition=UUID&contest=long_drive` (or `cradle`) | A registered `running` contest, including one explicitly reopened. Confirmed, exhibition and cancelled/no-points decisions never issue a warning. |

Selectors: `[data-attention-status]` (`role=status`), `[data-attention-list]`, `li[data-attention-kind="handicap|pair|scorecard|skills"]` (one literal kind), `a[data-attention-link]`, `button[data-attention-action="refresh|previous|next"]` (one literal action). Links are constructed from validated fields, not server-supplied URLs or HTML.

## `048_organizer_attention.sql`

**Handicap provenance is prospective.** `001` stores a non-null numeric index; `006` creates the new profile without supplying one. `profiles.handicap_needs_entry` is added with a constant `false` default: historical indexes, including zero and plus handicaps, remain on file. No rows are backfilled, and the migration does not claim that anyone previously verified a zero. New profiles created with the signup zero need entry; a nonzero index supplied at creation is on file. A subsequent authorized `UPDATE OF handicap_index`, including an explicit `0 → 0` save in the roster or a self profile save, clears the flag. Updating a name, photo, role or membership alone does not. Direct updates naming the flag are refused. Replaying 048 does not reset outstanding flags. Scoring numbers, privileges on the underlying tables and historical results are unchanged.

Existing roster consumers that distinguish unknown from scratch can select `handicap_needs_entry` alongside `handicap_index` in the qualified profile embed. Use `profile.handicap_needs_entry ? null : profile.handicap_index` rather than truthiness of the index. The checklist itself needs no profile embed.

**RPC:** `get_organizer_attention(target_tournament_id uuid, page_number integer default 1) → jsonb`. The server validates the signed-in user and `is_tournament_admin(target_tournament_id)` (global or active exact-edition administrator) before reading actions; other signed-in callers get `42501`, not an empty list. `anon`, `PUBLIC` and `service_role` receive no execute grant. Only this read projection is exposed; there is no new view or public feed. The trigger helper is not granted to API roles. A completed, archived or source-linked edition returns `state:'closed'`, with no items; a nonexistent edition is an error.

```
{tournament_id, state:'open'|'closed', page, page_size:25, total, items:[
  {kind:'handicap', member, name},
  {kind:'pair', pair, name, nine:1|2, started:boolean, played:integer},
  {kind:'scorecard', match, name},
  {kind:'skills', contest:'cradle'|'long_drive'}
]}
```

One fresh snapshot per read, only fields shown above. The page size is fixed, order has stable ID tie-breakers, and shrinking results clamp requests to the last valid page. No browser transfer of hole-level history, attempts, audit, winners, handicap values or full rosters. A successful empty **open** response means only that this checklist found nothing; it does not declare the trip ready to publish.

The component checks on visible entry/return, window focus, explicit refresh and once per visible minute. It coalesces in-flight requests, bounds each read to 15 seconds, clears private rows when hidden or on any failure, and ignores late replies from abandoned reads. Wrong-edition, truncated and malformed responses cannot become an all-clear. It uses no persistent/cache storage.

## Disposable verification

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
node --test --test-concurrency=2 --test-reporter=spec test/organizer-attention-database.test.js test/organizer-attention-browser.test.js
```

The PGlite suite executes the real migration chain and role-checked RPCs. It tests a populated 046 upgrade and 048 replay, signup → approval → confirmed scratch, active vs pending/captain/wrong-edition authority, one-sided/back-first/reopened nines, ordinary and Texas posted scores, a non-counting podium, cancellation, bounded pages and source-archived freeze. Chrome mounts the production module at phone width, consumes the real SQL projection through a loopback-only adapter, and checks exact links, revoked access, keyboard navigation, focus, retry, timeout and stale/hidden/disposed responses. No hosted Auth/PostgREST, production, or CI is used here.

Integration: combine 047/048 in numerical order, update the exact migration inventory, and run the real parent navigation/target-landing and authenticated disposable tests before release. These component tests do not claim to verify the parent’s landing controls.
