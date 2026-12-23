# `@cognitrack/desktop`

Silent Electron 30 + React 18 tray agent for CogniTrack. Polls foreground apps locally, optionally pairs with the Chrome-family MV3 extension for tab-switch counts, scores behavior with `@cognitrack/shared` (`4c.1`), and syncs daily aggregates to Firestore.

> This is the active desktop agent. The standalone `cognitrack-desktop` repo is archived.

## Process & Account Isolation Architecture

```mermaid
flowchart LR
  subgraph Main["Electron Main Process"]
    AC["accounts.ts (auth & lease)"]
    ID["deviceId.ts (installation-id-v1.txt)"]
    TR["activeWindowTracker.ts (5s poll, 60s idle)"]
    BB["browserBridge.ts (127.0.0.1 ephemeral)"]
    BP["batchProcessor.ts (4c.1)"]
    DB["sqliteStore.ts + activitySnapshotJournal.ts"]
    SY["@cognitrack/sync-engine"]
  end

  subgraph Renderer["Sandboxed Renderer (contextIsolation)"]
    UI["App.tsx / SignInPopover / TrayPopover"]
  end

  EX["apps/browser-extension (MV3)"] -->|"paired secret, 120s TTL"| BB
  BB --> TR
  UI -->|"token-gated preload IPC"| Main
  AC -->|"UID + install hash"| DB
  TR --> DB
  DB --> BP
  BP --> SY
  SY -->|"users/{uid}/sessions/{date}"| FS["Firestore"]
```

- **Auth ownership:** The main process owns Firebase email/password auth and Google provider credential exchange (`firebaseAuthBackend.ts`). A renderer UID alone cannot activate tracking or Firestore writes.
- **Storage layout (`userData`):**
  - `installation-id-v1.txt` — random 32-byte hex ID (`0o600`); no hardware serial or PII.
  - `accounts-v1/<sha256(uid, installationId)>/cognitrack.db` & `sync-queue.db` — isolated per authenticated account and installation.
  - Legacy unowned `db/` directories are never opened or auto-migrated.
- **Capture & browser pairing:**
  - `activeWindowTracker.ts`: `POLL_INTERVAL_MS = 5000`, `MAX_SAMPLE_GAP_MS = 10000`, `IDLE_THRESHOLD_S = 60`.
  - `browserBridge.ts`: binds `127.0.0.1:0`, validates `remoteAddress` and exact `Host`, one-use pairing token expires after `120000` ms.

## Local SQLite Schema

| Table | Store | Purpose |
|---|---|---|
| `app_events` | `sqliteStore.ts` | Local raw events; 7-day TTL trigger (`ttl_app_events`, 604,800,000 ms) |
| `daily_metrics` | `sqliteStore.ts` | Computed daily scalars + nullable `totalTimeMs`, `hourlySwitches`, `tabSwitches`, `hourlyTabSwitches` |
| `sync_queue` | `sqliteStore.ts` | Upsert queue keyed by `(user_id, date)`; status `pending → syncing → synced` or `failed` (retained after max retries) |
| `capture_dirty_days` | `sqliteStore.ts` | Days marked dirty via `capture_mark_dirty` trigger on `app_events` insert |
| `activity_snapshots` | `activitySnapshotJournal.ts` | Phase 5B.1 UTC-day v1 snapshot journal (`window_start_ms`, `revision`, `payload_json`, `acknowledged`); **no live writer connected yet** |

## IPC Surface

Defined in `src/index.ts`, `src/electron/main/ipcHandlers.ts`, and `src/electron/preload/index.ts`. All data/tracker handlers require the active session token and verify the caller is the trusted main frame.

| Channel | Direction | Purpose |
|---|---|---|
| `auth:snapshot` | Invoke | Return current `{ revision, session }` snapshot |
| `auth:signIn` | Invoke | Authenticate in main process |
| `auth:signOut` | Invoke | Revoke lease, stop tracker/bridge, clear session |
| `auth:changed` | Main → Renderer | Push auth state transitions |
| `tracker:status` | Invoke | Return `{ isTracking }` |
| `tracker:pause` / `tracker:resume` | Invoke | Stop or start tracking (requires active eligible lease) |
| `tray:getStats` | Invoke | Local `daily_metrics` summary + queue status |
| `tray:statsUpdate` | Main → Renderer | Push live tray stat updates |
| `sessions:getRange` | Invoke | Fetch session docs in `[from, to]` |
| `sync:pullDerivedMetrics` | Invoke | Fetch canonical `users/{uid}/derived/{date}` (`4b.1`) |
| `sync:pullMobileData` | Invoke | Fetch resolved mobile summary for a date |

**Tray menu actions (`src/index.ts`):** Tracking status indicator, Pause/Resume Tracking, **Copy browser pairing code**, **Disconnect browser extensions**, Sign Out, Quit CogniTrack.

## Key Files

- `src/index.ts` — App lifecycle, tray menu, auth IPC, browser bridge lifetime
- `src/electron/main/accounts.ts` & `firebaseAuthBackend.ts` — Revocable account leases & main-process auth
- `src/electron/main/ipcHandlers.ts` & `accountRequests.ts` — Token-gated IPC handlers & Firestore reads
- `src/electron/main/activeWindowTracker.ts` & `breakExtractor.ts` — Foreground/idle sampling
- `src/electron/main/browserBridge.ts` & `browserProtocol.ts` — Loopback extension pairing & validation
- `src/electron/main/batchProcessor.ts` & `desktopSync.ts` — Daily aggregation & sync wiring
- `src/electron/main/sqliteStore.ts` & `activitySnapshotJournal.ts` — Local persistence
- `src/electron/main/desktopCaptureProvenance.ts` — Phase 5B.2 provenance mapper (not wired to journal writer)
- `src/electron/main/deviceId.ts`, `macPermissions.ts`, `loadFirebaseConfig.ts`, `utils.ts`
- `src/electron/preload/index.ts` — `contextBridge` API (`ElectronAPI`)
- `src/renderer/` — `App.tsx`, `SignInPopover.tsx`, `TrayPopover.tsx`, `firebase.ts`, `index.css`

## Development, Tests & Packaging

Run from the monorepo root (Node 22, pnpm 9). Configure `apps/desktop/.env` from `.env.example`; the build emits a public-settings-only `dist-electron/firebase-config.json` (never bundle `.env` or service-account keys).

```bash
pnpm install --frozen-lockfile
pnpm dev:desktop
```

### Build & Smoke Tests

Run Node.js tests **before** rebuilding `better-sqlite3` for Electron:

```bash
pnpm build:all
pnpm test                                       # includes @cognitrack/desktop test:account
pnpm --filter @cognitrack/desktop rebuild-natives
pnpm --filter @cognitrack/desktop smoke:storage # Electron embedded Node + isolated SQLite
pnpm --filter @cognitrack/desktop smoke         # GUI shell/preload/IPC check (requires display)
```

Local emulator account-isolation check (uses synthetic `demo-cognitrack` project):

```bash
firebase emulators:exec --project demo-cognitrack --only auth,firestore \
  "node apps/desktop/scripts/smoke-account-emulator.cjs"
```

### Packaging

`electron-builder.yml` currently targets **Windows `x64`** (`nsis` per-user `asInvoker` + `portable`) and unpacks `**/*.node`, `better-sqlite3`, and `active-win`. macOS and Windows ARM64 packaging targets are not configured here.

```bash
pnpm --filter @cognitrack/desktop pack   # unpacked directory
pnpm --filter @cognitrack/desktop dist   # Windows x64 NSIS + portable in dist/
```
