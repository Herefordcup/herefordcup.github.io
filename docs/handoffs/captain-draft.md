# Captain draft: integration and verification

One opt-in draft per tournament. Migration `043_captain_draft.sql` creates no drafts, chooses no captains and makes no roster assignments. Opening either screen is read-only. Existing team codes remain `cardinal` (Blue) and `silver` (White).

## RPC contract

All calls use `client.rpc(name, namedArgs)` and return **one JSON object**, not an array or a table row. The viewer/picker is always `auth.uid()`; no endpoint accepts an actor or a claimed picker side.

| Name | Exact named arguments | Authority and effect |
| --- | --- | --- |
| `get_captain_draft` | `target_tournament_id uuid` | Active member of this tournament or global administrator. Reads current state; never starts or resets anything. |
| `start_captain_draft` | `target_tournament_id uuid`, `blue_captain_id uuid`, `white_captain_id uuid`, `pool_ids uuid[]`, `first_side text`, `pick_order text` | Global or active tournament administrator, current unarchived tournament, no previous draft. Choose two distinct active captains and at least one other active, unique golfer. The original six-argument call still requires compatible captains and unassigned pool players. |
| `start_captain_draft` (when replacing preset teams) | Same arguments plus `expected_teams jsonb` | The organizer sees which presets will change. This overload checks a map of exactly the selected golfers’ IDs to their observed sides (including null) under the tournament lock. On **Start draft**, the captains take the selected sides; noncaptains in the pool become unassigned until picked. A stale selection refuses the whole start. Unselected golfers and other tournaments keep their assignments. |
| `pick_captain_draft` | `target_tournament_id uuid`, `player_id uuid`, `expected_version integer` | Only the designated active captain on the server's next side, on an open, writable, consistent draft. Atomically records the next pick, its actor and time, writes that active membership's `team`/`updated_at`, increments the version and completes when the pool is exhausted. An organizer cannot proxy a pick. |
| `close_captain_draft` | `target_tournament_id uuid`, `expected_version integer` | Global or active tournament administrator; explicitly ends an open writable draft early. Bumps version, records who closed it, leaves all assignments and selections intact, releases the roster guard. No undo/restart or automatic reassignment of remaining players. |

Every successful RPC returns this snapshot, scoped to the caller:

```ts
type Side = 'cardinal' | 'silver';
type DraftSnapshot = {
  tournament_id: string;
  status: 'not_started' | 'open' | 'complete' | 'closed';
  version: number; // 0 before start; 1 at start; send the displayed version on pick/close
  writable: boolean; // edition is setup/open/live and has no generated archive; not an authorization grant
  can_start: boolean; can_pick: boolean; can_close: boolean; roster_conflict: boolean;
  first_side: Side | null; next_side: Side | null; pick_order: 'alternating' | 'snake' | null;
  roster: { id: string; name: string; team: Side | null }[]; // current active roster only
  entries: { id: string; name: string; side: Side | null; is_captain: boolean; pick_no: number | null }[];
};
```

Entries retain the starting name. Captains have a side but no pick number. Undrafted participants have no side or pick number. The remaining entries are ordered by pick number; each was selected by that side's designated captain. `next_side` is null when no turn is playable. Snake with Blue first is Blue, White, White, Blue, Blue, White, …; the version still changes on consecutive turns for the same captain. An odd-sized field is allowed.

`captain_drafts` and `captain_draft_entries` have RLS enabled, no API table grants, and no public policies. Authenticated users can call the four named RPCs; `start_captain_draft` has separate signatures for the strict legacy path and the reviewed preset override. Helper and trigger functions are private. The migration preserves pre-existing function owners/grants and reasserts the RPC-only roster write rule (including `TRUNCATE`, which bypasses row triggers). It does not change profile or membership roles. Each mutation takes the existing tournament advisory transaction lock and locks the authoritative tournament. The entries' primary/unique keys forbid duplicate people and numbered picks. A roster trigger rejects deletion, incompatible team/status or identity changes for participants in an open, current draft; role-only and unrelated roster edits still work. If an exceptional roster change has already occurred, picks fail closed; an organizer can close without erasing any history. Completed/archived tournaments and editions with generated Past Trips provenance are read-only even for administrators.

## Portable UI contract

Lazy-import `src/captain-draft.js` and call `await mount(container, ctx)` **after** inserting the visible host. The return value is a cleanup function. `ctx` is `{ client, tournament: {id,name,...}, userId, mode: 'admin'|'member', players, courses, signal, isVisible }`. Abort the signal or call cleanup on sign-out, account/tournament change or permanent unmount. `isVisible()` must describe the active host section. The parent owns navigation, headings, styling and release cache-busting. The feature adds one `.competition-tool` root; it does not fetch via the portal's general loaders, and does not infer eligibility or permission from cached `players` or `mode`.

- Admin → Players & teams → Captain draft: choose the Blue captain, White captain, first pick, pick order and participating pool. Current sides appear beside the names. The form lists exactly which preset sides a start will replace. Changing selections, refreshing or deploying does not start the draft or notify anyone.
- A confirmed pick queues the selected golfer’s existing welcome email. The last pick also queues a separate congratulations email for each captain, listing their own active team at that moment. Closing early does not announce a final roster. Both notices respect the member’s **Draft pick emails** setting. See [notification setup](../notification-setup.md).
- Member → Cup: authorized viewers see the turn, original captains, current Blue/White rosters, remaining field and pick history. Only the on-turn captain gets `Choose player` and `Confirm pick`. The admin route can also show these controls to an actual on-turn captain. Admin-only early close requires expanding the warning and choosing `Close and keep picks`; `Cancel` has no effect on data.
- `Refresh` is available on either screen. Open, writable drafts also read just the snapshot every 30 seconds if the document and section are visible and the user is not choosing. No polling of empty/complete/closed views, account queries, subscriptions or writes. Unchanged snapshots do not redraw; forms retain still-eligible choices after refresh. A late read cannot overwrite a write. A lost write acknowledgement is reconciled with **one read**, never an automatic second write; if that read fails, actions stay unavailable until Refresh succeeds.
- After a foreground mutation observes a new authoritative version, the root emits bubbling `captain-draft:changed` with `detail: { tournamentId, version }`. A host may invalidate its roster cache for the next safe refresh. Do not reload over another dirty roster or plan editor. Other sessions use the draft snapshot refresh; the event is not a cross-tab broadcast.

## Executable tests (local only)

```sh
npm ci --include=dev --ignore-scripts
node --test test/captain-draft-database.test.js
node --test test/captain-draft-browser.test.js
```

The fixture uses the locked PGlite package, real `pgcrypto`/`btree_gist`, the verbatim migration chain, synthetic identities and `SET LOCAL ROLE authenticated` with a fixture subject. Database coverage includes an actual 16-person finish, independent membership/history readback after each pick, wrong and repeated turns, overlapping snake requests with one version, cross-edition authorization, pending/outsider denial, ordinary roster edits, preserved history on close, lock readback, populated 042 upgrades/reapplication, exact grants and an independently published archive.

The browser suite uses Playwright with installed Chrome (`channel: 'chrome'`), blocks external requests and connects directly to those local database transactions through a named-argument RPC bridge. It exercises accessible controls rather than calling UI internals. It does **not** test a hosted Auth session, the PostgREST HTTP layer, Pages deployment or multi-backend PostgreSQL scheduling. PGlite serializes concurrent transactions; the overlapping-request fixture plus `pg_locks` confirms stale-version rejection and lock identity, not a two-server stress test. Host page navigation and cache-busted imports are integration responsibilities; no shared entrypoints are changed here.
