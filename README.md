# CogniTrack

Local-first cognitive load and dual-device attention fragmentation tracker. Each device captures activity locally, runs the heuristic scoring model on-device, and syncs only aggregated daily metrics to Firestore — never raw app names, window titles, URLs, or browsing history.

> **Status:** Active engineering — not yet certified for production release. Model outputs (`4c.1`) are product heuristics, not clinically or physiologically validated measurements. Mobile lives in the separate Flutter repo [cognitrack-app/cognitrack-mobile](https://github.com/cognitrack-app/cognitrack-mobile).

## System Architecture

```mermaid
flowchart TB
  subgraph Clients["On-Device Agents"]
    D["apps/desktop (Electron 30 + React 18)"]
    B["apps/browser-extension (MV3, opt-in)"]
    M["cognitrack-mobile (Flutter: Android / iOS)"]
  end

  B -->|"POST 127.0.0.1 (paired token)"| D

  subgraph Local["Local Storage (UID + installation scoped)"]
    DSQ["SQLite: app_events (7d TTL), daily_metrics, sync_queue"]
    AJ["SQLite: activity_snapshots (5B.1 schema only)"]
  end

  D --> DSQ
  D -.->|"no live writer yet"| AJ

  subgraph Firebase["Firebase"]
    FS["Firestore: users/{uid}/sessions/{date}"]
    CFG["users/{uid}/config/preferences"]
    FN["Cloud Functions v2 (mergeAgentData, refreshDerivedOnPreferences)"]
    DV["users/{uid}/derived/{date} (formula 4b.1)"]
  end

  DSQ -->|"SyncEngine backoff queue"| FS
  M -->|"phoneMetricsByDevice + mirror"| FS
  FS -->|"onDocumentWritten"| FN
  CFG -->|"onDocumentWritten"| FN
  FN -->|"atomic tx (session + 29 prior days)"| DV
  DV --> D
  DV --> M
```

## Monorepo Structure

```text
cognitrack/
├── apps/
│   ├── desktop/              # Electron tray agent — account-isolated SQLite, 5s window sampler
│   └── browser-extension/    # MV3 Chrome-family extension — opt-in tab-switch counts over loopback
├── packages/
│   ├── shared/               # Cognitive engine (4c.1), constants, types, derived model (4b.1), 5A/5B.2 contracts
│   ├── api-client/           # Firebase Auth & Firestore wrapper (auth, device, sessions)
│   └── sync-engine/          # Offline SyncQueue, SyncEngine, heartbeat
├── functions/src/
│   ├── merge.ts              # mergeAgentData, refreshDerivedOnPreferences
│   ├── daySources.ts         # Shared source validation, weighting & calibration logic
│   ├── derivations.ts        # computeDerivedDayMetrics (4b.1 read model)
│   ├── weeklyRollup.ts       # Scheduled weeklyRollup
│   ├── calibrateBaselines.ts # Scheduled calibrateBaselines
│   ├── cleanup.ts            # Scheduled cleanupOldSessions
│   ├── initUser.ts           # onDocumentCreated user initializer
│   ├── registerDevice.ts     # Callable registerDevice
│   ├── seedProtocols.ts      # Callable seedProtocols
│   ├── logProtocolSession.ts # Callable logProtocolSession
│   └── cache.ts              # Derived cache helpers
├── scripts/                  # Fixture generator & local emulator smoke tests
├── docs/                     # Active Phase 5 contracts & verification docs
├── firestore.rules
├── firestore.indexes.json
└── firebase.json             # Firestore (eur3) & local emulators
```

## Firestore Data Model

All user paths require `request.auth != null && request.auth.uid == uid` in [firestore.rules](./firestore.rules).

```text
/users/{uid}/
  sessions/{YYYY-MM-DD}        # Source writes: userId, deviceId, date, timezone, phoneMetrics,
                               #   phoneMetricsByDevice, desktopSessions, deletedAt, updatedAt
                               #   Server-only merge outputs protected on update; delete denied
    devices/{deviceId}         # Validated per-device session subcollection (delete denied)
  devices/{deviceId}           # Agent registration
  config/{doc}                 # User preferences (thresholds trigger derived refresh)
  protocol_sessions/{id}       # Client-logged protocol sessions
  derived/{YYYY-MM-DD}         # Read-only to clients; written by mergeAgentData / weeklyRollup
  weeklyReports/{weekId}       # Read-only to clients
  cache/{doc}                  # Read-only to clients
  combinedDays/{date}          # Read-only to clients
  rollups/{doc}                # Read-only to clients
/protocols/{protocolId}        # Readable by any authenticated user; Admin SDK writes only
```

Clients write `updatedAt` using `FieldValue.serverTimestamp()` (`rules` enforce `updatedAt == request.time`). Derived reads distinguish unavailable (`null`) from observed `0`.

## Heuristic Cognitive Model (`@cognitrack/shared`)

Defined in `packages/shared/src/constants.ts` (`COGNITIVE_MODEL_VERSION = '4c.1'`, `SYNC_PAYLOAD_SCHEMA_VERSION = 2`):

- **Working memory:** `WM_INITIAL = 100`, `WM_FLOOR = 15`, `WM_SWITCH_COST = 0.15`, `WM_BREAK_GAIN = 14` (only on explicitly observed qualifying inactivity >= 5 min; no elapsed-gap focus reward).
- **Attention residue decay:** $R(\Delta t) = e^{-\Delta t / \tau}$, $\tau = 7.67\text{ min}$ (460,200 ms), applied once per elapsed interval.
- **Cross-device & pickup weights:** `CROSS_DEVICE_MULTIPLIER = 2.2`, `PICKUP_PENALTY = 3.5`.
- **Normalization heuristics:** `DAILY_DEBT_THRESHOLD = 500`, `HOURLY_DEBT_THRESHOLD = 40`.
- **Asymmetric context distance matrix** (`FROM -> TO`):

| From \ To | `productive` | `tools` | `social` | `entertainment` | `passiveWaste` |
|---|---:|---:|---:|---:|---:|
| `productive` | 1.0 | 1.5 | 6.0 | 5.0 | 7.0 |
| `tools` | 2.0 | 1.5 | 5.0 | 4.0 | 6.0 |
| `social` | 8.0 | 5.0 | 2.0 | 2.5 | 1.5 |
| `entertainment` | 7.0 | 4.5 | 2.0 | 1.5 | 1.0 |
| `passiveWaste` | 9.0 | 6.0 | 1.5 | 1.0 | 1.0 |

> All weights and thresholds are product heuristics, not empirically calibrated or clinical scores.

## Prerequisites & Setup

| Tool | Version |
|---|---|
| Node.js | `>=22 <23` |
| pnpm | `>=9 <10` (`pnpm@9.15.9`) |
| Python | `3.11` (for `better-sqlite3` / `node-gyp@9.4.1`) |
| Java | `21` (for Firebase emulator smokes) |

```bash
pnpm install --frozen-lockfile
cp apps/desktop/.env.example apps/desktop/.env
# Fill in public Firebase Web app keys (never commit .env)
```

## Development, Build & Test

```bash
# Build
pnpm build:shared          # @cognitrack/shared
pnpm build:core            # shared + api-client + sync-engine
pnpm build:functions       # shared + Cloud Functions
pnpm build:all             # core + functions + desktop

# Run Node.js tests (BEFORE rebuilding better-sqlite3 for Electron)
pnpm test

# Start desktop agent (rebuilds native SQLite for Electron, runs Vite + Electron)
pnpm dev:desktop

# Watch Cloud Functions
pnpm dev:functions

# Start local emulators (Auth 9099, Functions 5001, Firestore 8080, UI 4000)
pnpm emulators

# Deploy (always specify --only)
pnpm deploy:firestore
pnpm deploy:functions
```

### Verification & Contract Checks

```bash
# Check derived read-model contract fixture matches compiled functions
node scripts/generate-derived-fixture.cjs | diff -u scripts/fixtures/derived-day-v4b.json -

# Auth + Firestore persistence & rules smoke (demo project only)
firebase emulators:exec --project demo-cognitrack --only auth,firestore \
  "node scripts/smoke-derived-day-emulator.cjs && node scripts/smoke-phone-schema-emulator.cjs"

# Live Firestore trigger convergence smoke
firebase emulators:exec --project demo-cognitrack --only auth,firestore,functions \
  "node scripts/smoke-derived-trigger-emulator.cjs"
```

### Desktop Packaging

`apps/desktop/electron-builder.yml` currently configures **Windows `x64`** (`nsis` + `portable`) only. macOS and Windows ARM64 packaging targets are not configured in this monorepo.

```bash
pnpm --filter @cognitrack/desktop build
pnpm --filter @cognitrack/desktop pack   # unpacked directory
pnpm --filter @cognitrack/desktop dist   # Windows x64 installer + portable
```

## Phase 5 Status (Local-First Timeline)

- **5A ([docs/PHASE_5A_TIMELINE_CONTRACT.md](./docs/PHASE_5A_TIMELINE_CONTRACT.md)):** Pure v1 UTC-day interval snapshot contract, revision replay, and uncertainty bounds math.
- **5B.1 ([docs/PHASE_5B1_VERIFICATION.md](./docs/PHASE_5B1_VERIFICATION.md)):** Account-owned SQLite `activity_snapshots` journal schema (no production writer connected).
- **5B.2 (in progress):** Clock-era provenance, desktop/Android mappers, observation qualification, iOS interval gate (no live time authority enabled; no plaintext timeline upload).

## Troubleshooting

- **`better-sqlite3` ABI mismatch:** `pnpm test` needs the Node 22 binary; Electron needs the Electron 30 binary (`pnpm --filter @cognitrack/desktop rebuild-natives`). Run `pnpm test` before `rebuild-natives`.
- **No tracking on macOS:** Grant Accessibility access (`System Settings → Privacy & Security → Accessibility`) and relaunch.
- **Desktop stays paused after launch:** Main-process authentication is required; renderer sign-in alone does not enable tracking or Firestore writes.
- **Derived document missing:** Ensure both clients share the same Firebase UID, check `firebase functions:log`, and verify `updatedAt` rules match `firestore.rules`.

## Privacy

- Raw events (`app_events`) stay in local SQLite with a 7-day TTL trigger.
- Device identity is a random 32-byte hex installation ID (`installation-id-v1.txt`), not a hardware serial.
- Browser tab capture (`apps/browser-extension`) is strictly opt-in, excludes incognito windows (`"incognito": "not_allowed"`), requests only `storage`, `alarms`, and `http://127.0.0.1/*`, and never persists URLs, titles, or browsing history.
