# Organizer Friday tee sheet

`src/friday-tee-sheet.js?v=weekend-flow-1` exports `async mount(container, ctx)` and returns a disposer. Mount in the authenticated `friday` competition slot; the host supplies `client`, `userId`, `mode`, the current `tournament` (including `status`, `starts_on`, `ends_on`), current `players`, `refreshPlayers`, `courses`, `signal` and `isVisible`. The host links `friday-tee-sheet.css?v=weekend-flow-1`. No new client, service, dependency, persistent local draft, score-entry path or migration is introduced here.

## What the organizer does

1. Open Friday from Rounds & pairings. An existing sheet opens read-only. Otherwise `is_tournament_admin(target_tournament_id)` and the draft’s authoritative writable state must permit setup. Only captains and picks with recorded sides play. After an explicit early close, unpicked entrants are listed separately even if later assigned a side manually. Every confirmed player must still have a matching active Cup side and a reported index. Zero and plus indexes are valid. A missing index links to **that member** under `admin.html?tool=roster&edition=…&member=…`.
2. Both trip date bounds must be known. Choose an in-trip Friday (only a single in-trip Friday is prefilled). Select **Pinehurst No. 3** for morning Texas and **Pinehurst No. 4** for afternoon pairs; the exact venues must be active and available on that date. Select and confirm an M/U rated tee with all 18 holes and unique stroke indexes 1–18; eligible White tees are suggestions, never confirmed defaults. Choose the Texas drive minimum and paired tie policy. Enter a distinct Eastern time for every card: Texas **before noon**, pairs **at noon or later**. The preview and submission use the same chronological order without changing player slots. A sheet has at most 64 tee times.
3. Set up one 2- or 4-player single-side Texas squad per time, and 2 Blue + 2 White in each paired match. Choose a player already assigned in that round to move them instead of duplicating them. Move a whole lineup to the previous/next slot to swap the two lineups while keeping their tee times in place. Add/remove controls edit only this layout. **Still to resolve** lists names, duplicate times, invalid lineups and missing settings.
4. **Review entire tee sheet** displays both rounds together: all times, names, sides, courses, tees and rules. **Back to editing** invalidates review. Check **I reviewed both Friday rounds**, then explicitly **Publish Friday tee sheet**. Opening, changing tabs, filling controls, previewing, refreshing and reopening do not create cards.

## Read/write boundary

The only write is `publish_friday_tee_sheet({ target_tournament_id, request_id, draft_version, sheet_payload })`. The payload has exactly `date`, `texas: { course_id, tee_id, required_tee_shots }`, `pairs: { course_id, tee_id, tie_rule }`, and `groups: [{kind, starts_at, blue, white}]`. Dispatch rechecks the edition’s saved sheet, organizer predicate, current draft version/field and freshly scoped player roster. The atomic server publisher must independently validate these under lock and refuse pre-existing or started native cards. The UI never tries the old planners or a direct table write as a fallback.

Each dispatch is followed by a separate `get_friday_tee_sheet({ target_tournament_id })`. An unknown receipt allows **read-only Refresh**, not another mutation. Per [the 047 contract](friday-sheet-data.md), **`sheet.id` is the request UUID**. Confirmation also checks the draft version, both round rule objects, native course/tee IDs, exact instants, and every ordered player slot. An available receipt must agree on each native card ID. Missing rules are an invalid projection, not permission to supply them from the form. Another confirmation's identical schedule can be displayed as published but never acknowledged as this request.

## Stable selectors for the disposable signed-in journey

Scope all selectors to `[data-competition-slot="friday"]`. Use actual fixture IDs, not visible name matches when two golfers or tees share a name.

| Control / evidence | Selector |
|---|---|
| Editor; Blue / White field | `[data-friday-editor]`; `[data-friday-roster="blue"] li`, `[data-friday-roster="white"] li` |
| Early-closed draft’s excluded pool | `[data-friday-unpicked]`; these players have no slot options |
| Friday date | `[name="friday-date"]` |
| Switch round | `[data-friday-action="show-texas"]`, `[data-friday-action="show-pairs"]` |
| Selected round and venue/rules | `[data-friday-round="texas"]` or `[data-friday-round="pairs"]`; inside: `[name="course"]`, `[name="tee"]`, `[name="confirmed"]`, `[name="required_tee_shots"]` or `[name="tie_rule"]` (`split` / `no_award`) |
| Group within round | `[data-friday-group="texas"][data-friday-index="1"]` (index is 1-based within its round); similarly `pairs` |
| Time, Texas size and players within a group | `[name="time"]` (`HH:MM` Eastern), `[name="size"]` (`2`/`4`); `[data-friday-slot="blue-1"]`, `[data-friday-slot="white-1"]`, etc. |
| Group operations | `[data-friday-action="add-blue"]`, `add-white`, `add-pairs`; within group: `remove-group`, `move-previous`, `move-next` |
| Problems; enter review | `[data-friday-issues]`; `[data-friday-action="review"]` |
| Entire preview, per-card rows | `[data-friday-preview]`; `[data-friday-row="texas"]`, `[data-friday-row="pairs"]` |
| Change, approve preview, publish | `[data-friday-action="edit"]`, `[name="reviewed"]`, `[data-friday-action="publish"]` |
| Saved readback, not a local preview | `[data-friday-published="<sheet UUID>"] [data-friday-card="<native card UUID>"]`; the Texas ID is `matches.id`, paired is `pair_scramble_matches.id` |
| Status and safe retry | `[data-friday-status]`; `[data-friday-action="refresh"]` |

## Verification

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
# The cross-feature Chrome test uses the repository's migration chain through 048.
node --test --test-concurrency=1 test/friday-tee-sheet.test.js test/friday-tee-sheet-browser.test.js
npm test
```

The `real 047:` Chrome test uses the checked-in migration chain through 048. It closes a captain draft early, manually assigns the unpicked golfer a side, enters White's tee time before Blue's, and publishes two Texas cards and one noon pair card through 047. A second organizer reviews the same layout under a different confirmation ID. If that reply is lost, the organizer sees the actual saved sheet, not a success message for their own request. A signed-in player's independent read and the native records verify IDs, times, sides and playing order. Another test previews all 16 drafted players without writing a card. These tests run against PGlite, not hosted Supabase Auth or PostgREST; no live tournament data is used.
