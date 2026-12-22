# Phase 3A — Desktop application capture accuracy

Verification date: 2026-12-22. Branch: `repair/p03a-desktop-capture`. Base: the remotely verified, still-pending Phase 2B branch at `6d7f729cb10be11a3498e6568289a35bf6a5ad5e`. At final remote check, core `main` was `6dae8a1b338d545ab6409c3a489e09670618009c`. Review this as a stacked change against Phase 2B; merge Phase 2B first, then check/rebase the Phase 3A diff onto the actual merged main before opening a PR against main. No mobile repository, physical user profile, production Firebase, UI design, or shared cognitive scoring formula was modified.

## Findings and repairs

| Defect in the previous capture pipeline | Repair | Location |
| --- | --- | --- |
| The new app incorrectly received the elapsed time since the preceding switch. Staying in one app generated no additional duration. | Store a bounded elapsed interval attributed to the previously observed foreground app; record a separate zero-duration event only on an observed change of app identity. | `activeWindowTracker.ts`, `sqliteStore.ts` |
| First observation, resume and return from idle were counted as switches. Distinct names such as Terminal/Warp could collapse to the same canonical ID. | Establish a fresh baseline without a switch; compare the in-memory observed name rather than category/canonical alias. | `activeWindowTracker.ts` |
| Lock/suspend and rejected or stale OS queries could extend active time across an unknown period. | Clear the observation on lock, unlock, suspend, resume, stop, failed/missing query, excess delay or wall-clock discontinuity; reject results from old generations. Prevent overlap after wall-clock rollback (including tracker restart). | `activeWindowTracker.ts` |
| `totalTimeMs = totalSwitches * 300000`; `hourlySwitches` was always zero. | Sum sampled active durations; count actual switch events into local hourly bins; compute focused-category duration and category breakdown from the same durations. Persist total time and hourly switches in local daily metrics as well as payload. | `batchProcessor.ts`, `sqliteStore.ts` |
| A lone idle marker could be expanded until the next switch or current wall time, even across a pause or old date. | Coalesce adjacent measured idle spans only; require at least five minutes of observed inactivity per day; no inferred sleep or structured break from OS inactivity. Supply confirmed breaks, not ticks, to the unchanged cognitive engine. | `breakExtractor.ts`, `batchProcessor.ts` |
| An interval crossing midnight was not split; using event time versus snapshot update time could miss newly inserted previous-day observations. | Split at local midnight and persist spans/switch atomically. Track dirty days on insertion, clear only after outbox enqueue and successful local snapshot, batch all dirty dates at startup, periodic checkpoint and retirement. | `sqliteStore.ts`, `activeWindowTracker.ts`, `batchProcessor.ts`, `index.ts`, `accounts.ts` |
| A pending list or in-flight upload could acknowledge an older same-day snapshot and mark the newer captured payload as synced. | Claim the exact serialized queued payload; after its request completes, acknowledge/retry only that revision. Requeue a superseding payload instead. Do not retry the stale pending list item. | `packages/sync-engine/src/sync.ts` |

## Capture contract

- The desktop agent is an **app-level 5-second sampler**. The first successful sample establishes a baseline. Each consecutive valid sample within a maximum 10-second gap contributes the preceding app's elapsed time (sampled estimate, not exact OS usage). A changed foreground app observed at the new sample records one switch. Fast switches between polls, same-name app processes and browser tabs/windows are not distinguishable by this source.
- Idle policy is 60 seconds without input; active time includes the grace period. Split active/idle at the estimated threshold crossing; on return from idle, close the idle span at the last input, without guessing which app was open before the next observed sample. A gap or a locked/suspended/paused detector is **unknown, not verified active time or a proven break**. A final unsampled tail is not counted. Incoming results after account retirement or lock/unlock cannot create a row for a different session.
- Elapsed timing compares epoch and monotonic clocks, limits accepted sample gaps and returned native-query latency, and rejects backward overlaps. A native query that never resolves can still stall capture until a lifecycle restart; it is not counted as activity. Local day splitting uses calendar midnight (not a fixed 24-hour day). The day/timezone model still uses the current local OS timezone; moving between timezones while retaining raw data requires a dedicated migration/aggregation design.
- Raw `active` and `idle-span` events are desktop-local only; the engine receives actual switches and qualifying break events, not synthetic five-second switches. The cloud payload schema is unchanged. macOS active-win 8.2.1 calls disable the accessibility permission check (URL retrieval) and screen recording permission check (window title) options; the existing app permission consent gate is preserved. On Windows the underlying library may return metadata beyond app name, but our tracker does not read or persist window title/URL, process path, screenshots, tab content or raw names in the cloud. The normalized app IDs remain local as before.
- Local database migration is additive: nullable `totalTimeMs` and `hourlySwitches` columns, a `capture_dirty_days` table and insertion trigger. Existing computed rows are retained; old fields not previously measured remain null. Previously dirty legacy rows are seeded using the old watermark logic. On replay of a legacy-only day, its historical switch durations are best-effort, not verified measurements. If a day includes new spans, its time totals use new measured spans only; historical switch events can still contribute legacy counts. A mid-day upgrade therefore cannot reconstruct the earlier day's exact activity. Prefer upgrading at a day boundary. Existing raw-event retention policy is unchanged.
- Same-account stale acknowledgement is protected locally by exact payload comparison. Already-submitted requests from a retired process cannot be recalled; a globally monotonic revision/version contract across process crashes and multiple devices is still open.

## Verification performed

| Verification | Observed result |
| --- | --- |
| Full workspace build (synthetic Firebase config) | Passed |
| `pnpm test` | **126 passed, 0 failed**: shared 70; API 9; sync-engine 14; functions 5; desktop 28 |
| Capture regressions against 2B before implementation | 10 failed as expected; after repair passed |
| Dirty-date checkpoint and local metric persistence regressions | 2 reproduced failures before repair; both passed after repair |
| Superseded upload regressions | 3 failed on previous queue behavior; passed after repair |
| Capture suite under `TZ=Europe/Copenhagen` and `TZ=America/Los_Angeles` | 18/18 each, including DST and local midnight tests |
| Native ABI under Electron embedded runtime | Capture 18/18; account isolation 10/10; storage smoke passed |
| Local Firebase Auth + Firestore emulators | Passed, including actual tracker with injected OS and clock observations, SQLite/offline replay, exact `totalTimeMs` and hourly switch distribution in stored document, cross-account rules, device registration, synthetic phone data merge and synthetic Google credential exchange |
| Full Electron GUI startup smoke (macOS) | **Passed:** signed-out screen rendered, unauthenticated tracking/sync disabled, raw UID sign-in rejected, storage smoke passed (using synthetic Firebase settings) |
| Windows GUI `smoke`, physical OS/window capture, real browser-tab tracking, real Android/iOS and staging Google popup | Not verified in this environment |

The 18 new capture tests additionally cover old schema migration, stale query discard, idle-only category zeroes, confirmed break bounds, DST fold, rollback and dirty previous-day republishing. An additional mutation check confirmed the most-used-app history test fails if the old switch-only duration query is restored. The 3 new sync tests cover an earlier successful or failed upload superseded by newer same-day data and another pending date overwritten while waiting for the first upload. The previous 105 tests still pass; the Phase 2B tracker regression now asserts fresh baselines and genuine elapsed samples rather than the old incorrect startup switches. The Firebase integration used real local SDK calls and the actual repository Firestore rules, with no production credentials/data. Native/OS sample inputs in automated tests are controlled fixtures; no real user window activity is collected by these tests.

## Reproduction

Use Node 22 and pnpm 9; run Node tests before rebuilding native SQLite for Electron. Synthetic settings are identical to CI:

```sh
export FIREBASE_API_KEY=test-key-abcdef123456789-suffix
export FIREBASE_AUTH_DOMAIN=demo-cognitrack.firebaseapp.com
export FIREBASE_PROJECT_ID=demo-cognitrack
export FIREBASE_STORAGE_BUCKET=demo-cognitrack.appspot.com
export FIREBASE_MESSAGING_SENDER_ID=123456789012
export FIREBASE_APP_ID=1:123456789012:web:abcdef123456789
pnpm install --frozen-lockfile
pnpm build:all
pnpm test
TZ=Europe/Copenhagen node --test apps/desktop/tests/captureAccuracy.test.cjs
TZ=America/Los_Angeles node --test apps/desktop/tests/captureAccuracy.test.cjs
firebase emulators:exec --project demo-cognitrack --only auth,firestore 'node apps/desktop/scripts/smoke-account-emulator.cjs'
pnpm --filter @cognitrack/desktop rebuild-natives
pnpm --filter @cognitrack/desktop smoke:storage
pnpm --filter @cognitrack/desktop smoke
```

Verification rebuilt `better-sqlite3` for both Electron 30 and Node `v22.18.0` on macOS using synthetic Firebase settings and temporary localhost emulator ports. No lockfile/config/rules changes or real credentials are in this patch.

## Physical release gates and next modules

1. On a working Mac and Windows staging install, sign in with a disposable account. Keep Code foreground for about 30 s, switch to another application for 30 s, then switch once more. Compare logged local sample durations (allow polling uncertainty) and switch counts to actual actions. Starting and resuming must not add switch counts.
2. Lock, suspend, pause and resume; activity counts/duration must not include the gap. Test a known input-idle period exceeding six minutes and confirm a single bounded idle break. Verify screen-recording permission is not prompted for the app-name sampling path, and observe behavior if accessibility permission is revoked. Confirm native GUI `smoke` also passes on Windows.
3. With the same staging UID and device, exercise offline replay and multiple same-day revisions; confirm cloud latest metrics match local snapshot. Verify an unrelated account cannot view this data. Exercise the Phase 2B fresh-login behavior and secure migration with disposable profiles before releasing.
4. **3B browser-tab capture:** implement a consent-based browser integration using activation/focus events and ephemeral IDs only (no titles or URLs). Make coverage explicit by browser/platform; do not treat a foreground browser as a count of tab switches. Confirm browser focus and idle/lock gating, and avoid double counting app vs tab activations.
5. Subsequent modules: Android native usage capture and iOS Screen Time capability/permission verification; event-level multi-device overlap and same-account global ordering; cognitive engine parity/units/recovery correctness. `totalFocusedTime` is productive+tools duration only, not physiological focus. Current `calculateCognitiveDebt` is a behavioral proxy; sustained-focus behavior and shared percentage rounding (passiveWaste absorbs fractional remainder) need their own metric-validation module. Do not label simultaneous devices or neural load as directly measured by this patch.
