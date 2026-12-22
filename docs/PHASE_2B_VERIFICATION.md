# Phase 2B — Desktop account isolation

Verification date: 2026-12-22. Core repository baseline: `6dae8a1b338d` (Phase 1A merge). The maintained desktop agent is `apps/desktop` in the core monorepo. The archived standalone desktop repository was not modified. Phase 2A mobile merge was verified separately; no mobile source is changed here.

## Findings and repairs

| Problem | Repair | Main locations |
| --- | --- | --- |
| Renderer supplied a UID but the process responsible for Firestore writes was not authenticated. | Main owns Firebase email/password authentication and exchanges a Google provider credential, verifies its current UID, and creates a revocable account session. An arbitrary UID cannot activate storage or tracking. | `accounts.ts`, `firebaseAuthBackend.ts`, `index.ts`, `SignInPopover.tsx`, `firebase.ts` |
| Shared persistent local storage, queue and hardware-based identity made account switching unsafe. | Use a random persistent installation ID and separate SQLite history/outbox directories keyed by authenticated UID and installation. Validate UID, device and date at the writer boundary. No automatic import of owner-unknown legacy data. | `accounts.ts`, `deviceId.ts`, `sqliteStore.ts` |
| Timers, asynchronous tracker queries, IPC and renderer results could outlive their account. | Revoke before logout/switch; stop account-scoped tracker, heartbeat and scheduler; gate callbacks and IPC by the current session token; isolate renderer state. Reject IPC from a different WebContents or subframe. | `index.ts`, `activeWindowTracker.ts`, `ipcHandlers.ts`, `accountRequests.ts`, `preload/index.ts`, `App.tsx` |
| An in-flight sync could acknowledge a row or use a closed SQLite connection after retirement. | Stop disposed-engine continuations and preserve the syncing row for recovery on the next login. Validate the stored ownership envelope before invoking the writer. | `packages/sync-engine/src/sync.ts` |
| Already stored events could be omitted from the final local snapshot when logging out or restarting. | Batch unprocessed owned dates locally without uploading after revocation. Queue the summary before advancing the local metrics watermark. | `accounts.ts`, `batchProcessor.ts`, `sqliteStore.ts` |

Main-process storage paths inside Electron `userData`:

- `installation-id-v1.txt`: random persistent ID (new installation identity, not a hardware identifier).
- `accounts-v1/<SHA-256 of UID and installation ID>/cognitrack.db` and `sync-queue.db`: account-scoped databases.
- The legacy `db` directory and old device identity cache are left intact and are not opened or automatically migrated.

## Executed verification

| Check | Result |
| --- | --- |
| Baseline workspace tests | 93 passed |
| Patched workspace `pnpm test` | **105 passed, 0 failed**: shared 70, API client 9, sync-engine 11, functions 5, desktop account 10 |
| `pnpm build:all` | Passed using synthetic Firebase settings |
| Desktop account tests under embedded Electron/real native SQLite | 10 passed, 0 failed (additional execution of the same suite) |
| `smoke:storage` under Electron | Passed: real SQLite, batch, durable outbox, injected writer |
| Local Firebase Auth + Firestore emulators | Passed: real Firebase SDK authentication, account A/B offline queue isolation and replay, device registration, repository rules denying B access to A's document, desktop and synthetic phone data preserved in one daily document, synthetic Google provider credential exchange |
| Full GUI `smoke` (macOS Electron BrowserWindow, renderer, preload, IPC, SQLite storage) | **Passed:** signed-out screen rendered (`Continue with Google`), unauthenticated tracking/sync disabled, no legacy `db` or `accounts-v1` directory created, raw UID sign-in rejected, storage exercise passed (using synthetic Firebase settings) |
| Windows GUI `smoke`, physical Mac/Windows tracking, real Google OAuth popup, or staging/production Firebase | Not verified |

The 10 desktop tests exercise isolated real SQLite databases, A→B→A replay, cancellation of stale credential exchange, rejecting unverified identity, revocation on Firebase UID change, mismatched writer identities, persistent installation identity, late native-window query discard, final persisted-event batch, delayed mobile response isolation, and enqueue failure before metrics watermark updates. Native window query and transport are injected for these tests; the emulator checks actual Firebase SDK requests against local Firestore rules. The two added shared sync tests exercise disposed-engine handling for successful and failed in-flight uploads. No production login, write, deployment, or real phone device was used.

## Reproduction

Use Node 22, pnpm 9, and the repository's existing lockfile. Run Node tests before rebuilding the SQLite native binary for Electron.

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
# Requires Firebase CLI, Java and available emulator ports.
# Explicit demo project; the script rejects non-local emulator endpoints.
firebase emulators:exec --project demo-cognitrack --only auth,firestore 'node apps/desktop/scripts/smoke-account-emulator.cjs'
pnpm --filter @cognitrack/desktop rebuild-natives
pnpm --filter @cognitrack/desktop smoke:storage
pnpm --filter @cognitrack/desktop smoke
```

Verification rebuilt `better-sqlite3` for both Node `v22.18.0` and Electron 30 on macOS using synthetic Firebase configuration. Emulator verification used temporary local ports and the repository's Firestore rules. No Firebase credentials or emulator logs are tracked.

## Behavior change and limits

- Main authentication is currently in memory: **a complete desktop restart requires fresh sign-in**, including automatic hidden startup. There is deliberately no silent restoration of an unverified renderer UID. Secure persistent authenticated-session restoration is a follow-up requirement.
- The Google exchange was tested with an emulator-generated synthetic provider credential. A real Google authorization popup, production/staging provider configuration, and the installed Electron authentication flow still need manual verification. The emulator does not establish that Google accepts the embedded browser flow.
- Legacy owner-unknown data is quarantined by leaving its original files unopened; do not copy it into a new account directory without a validated ownership/migration plan. Existing device registrations in Firestore are not removed. Restoring/cloning a whole profile may retain the same installation ID. Separate files are application-level partitioning, not OS-user isolation or encryption at rest.
- Already submitted Firebase requests cannot be recalled. The writer freezes the UID/device path and the repository rules enforce authenticated ownership; revoked callbacks cannot update a retired local database or active UI. Complete simultaneous-device ordering and newer same-day revisions overtaking an upload are outside this module.
- This patch persists already stored raw events, not unrecorded active-window duration. Cross-midnight/clock-change ingestion, browser-tab capture accuracy, native OS permissions, true duration measurement, metric parity, and concurrent-device aggregation still require dedicated modules. Existing `hourlySwitches` zeros and estimated `totalTimeMs` in desktop payloads were deliberately not changed; `phoneMetrics` is still one mobile map per day, not one map per phone.
- No UI redesign or cognitive scoring formula changes. The tray exposes a functional sign-out action.

## Release gate (not yet satisfied)

Before merging for release, run the GUI smoke on Windows as well, then validate end-to-end using two **disposable staging accounts**, not real history:

1. Start signed out. Confirm tracking is disabled and no account-specific databases are opened. Log in using email, then separately verify the actual Google authorization flow.
2. With A signed in, grant the OS permissions and switch applications. Confirm A's history and Firestore document; disconnect the network after sign-in, generate more recorded activity, and sign out.
3. Reconnect, sign in as B. Check B sees no A history or queue and receives only B data. Log out and re-enter A: A's offline data should upload to A only. Test logout during a pending network write.
4. Verify the same behavior on Windows and with a physical Android/iOS device on the same staging UID; verify a different UID cannot view the history. Check platform-specific capture separately from this security gate.
5. Quit and restart: confirm the sign-in requirement, old owned database availability after reauthentication, and no signed-out recording. Validate the new install ID and legacy-data handling; document a recovery plan before upgrading existing users.

This change is locally verified at code, native SQLite, and local Firebase integration layers. The full desktop UI/OS integration and staging release gates remain open.
