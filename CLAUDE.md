# CLAUDE.md

Guidance for coding agents working in `cognitrack-app/cognitrack`.

## Repository Layout

This is a **pnpm 9 / Node 22** monorepo. Mobile does **not** live here — it is the sibling Flutter repo `cognitrack-mobile`.

```text
cognitrack/
├── apps/
│   ├── desktop/              # Electron 30 + React 18 tray agent (Windows x64 packaging configured)
│   └── browser-extension/    # MV3 opt-in tab-switch extension (Chrome-family, loopback only)
├── packages/
│   ├── shared/               # Cognitive engine, types, constants, derived read model, timeline & clock contracts
│   ├── api-client/           # Firebase Auth/Firestore client wrapper (auth, device, sessions)
│   └── sync-engine/          # SQLite-backed offline SyncQueue, SyncEngine, heartbeat
├── functions/                # Firebase Cloud Functions v2 (Node 22, TypeScript)
├── scripts/                  # Fixture generation & Auth/Firestore/Functions emulator smoke scripts
├── docs/                     # Active Phase 5 contracts & verification docs
├── firestore.rules           # UID-scoped rules; server-owned derived/rollup docs are read-only
├── firestore.indexes.json
└── firebase.json             # Region eur3 DB, emulators (auth 9099, fn 5001, fs 8080, ui 4000)
```

> Do not reference `apps/mobile`, `apps/web`, `apps/desktop-mac`, `apps/desktop-windows`, `packages/cognitive-engine`, or the archived standalone `cognitrack-desktop` repo — none are active here.

## Architecture & Data Flow

```mermaid
flowchart LR
  AW["activeWindowTracker (5s)"] --> DB["Account SQLite"]
  EX["MV3 Extension (127.0.0.1)"] -->|"paired"| AW
  DB --> BP["batchProcessor (4c.1)"]
  BP --> SQ["SyncQueue / SyncEngine"]
  SQ -->|"users/{uid}/sessions/{date}"| FS["Firestore"]
  FS -->|"onDocumentWritten"| MG["mergeAgentData"]
  CFG["users/{uid}/config/preferences"] -->|"onDocumentWritten"| RP["refreshDerivedOnPreferences"]
  MG --> DV["users/{uid}/derived/{date} (4b.1)"]
  RP --> DV
  DV --> IPC["ipcHandlers (sync:pullDerivedMetrics)"]
```

- **Account isolation:** Main process owns Firebase auth (`accounts.ts`, `firebaseAuthBackend.ts`). Renderer UIDs alone cannot enable tracking or writes. Storage lives under `userData/accounts-v1/<sha256(uid, installationId)>/` (`cognitrack.db`, `sync-queue.db`); `installation-id-v1.txt` is a random 32-byte hex ID.
- **Model & schema versions:**
  - `COGNITIVE_MODEL_VERSION = '4c.1'` (`packages/shared/src/constants.ts`) — heuristic scoring, single elapsed-time residue decay, no elapsed-gap focus reward.
  - `SYNC_PAYLOAD_SCHEMA_VERSION = 2`.
  - Derived read model `formula_version = '4b.1'` (`packages/shared/src/derivedReadModel.ts`) — missing/unavailable values are `null`, never fabricated zeros.
- **Timeline / provenance modules (not yet wired to live writers or transport):**
  - `packages/shared/src/metrics/activityTimeline.ts` — Phase 5A v1 UTC-window snapshot contract & bounds math.
  - `packages/shared/src/metrics/clockProvenance.ts` & `observationQualification.ts` — Phase 5B.2 clock-era & observation qualification (mirrored in `cognitrack-mobile`).
  - `apps/desktop/src/electron/main/activitySnapshotJournal.ts` — Phase 5B.1 SQLite `activity_snapshots` table (schema ready, no production writer yet).
  - The Phase 5C.1 coordinator in `packages/shared/src/runtime/` and its Dart counterpart share the `measurement-runtime-v1.json` contract.
  - The Phase 5C.2 desktop wiring connects the existing tracker to the measurement adapter on request. `pollTransitionDiagnostics.ts` keeps delayed browser diagnostics separate from the merged live transition window. Startup, persistence and transport remain explicit dependencies.
  - Phase 5C.3 forwards the producer sequence and correction marker to storage. The runtime acknowledges a single committed snapshot and retries lost acknowledgements. The Android producer borrows the active capture grant. Production interval collection stays gated.

## Key Files

- **Shared (`packages/shared/src/`):** `cognitiveEngine.ts`, `constants.ts`, `types.ts`, `appNormalizer.ts`, `fragmentation.ts`, `residueDecay.ts`, `velocityMultiplier.ts`, `dateUtils.ts`, `phoneMetricsResolution.ts`, `derivedReadModel.ts`, `syncUtils.ts`, `metrics/{activityTimeline,categoryPct,clockProvenance,observationQualification,evidenceContract,overlap}.ts`, `runtime/{runtimeState,runtimePorts,runtimeHealth,measurementRuntime}.ts`, `sync/{debounce,heartbeat,online,queue,timezone}.ts`.
- **Cloud Functions (`functions/src/index.ts`):**
  - Triggers (`merge.ts`): `mergeAgentData`, `refreshDerivedOnPreferences`
  - Scheduled: `weeklyRollup` (`weeklyRollup.ts`), `cleanupOldSessions` (`cleanup.ts`), `calibrateBaselines` (`calibrateBaselines.ts`)
  - Auth/user/callables: `initUser` (`initUser.ts`), `registerDevice` (`registerDevice.ts`), `seedProtocols` (`seedProtocols.ts`), `logProtocolSession` (`logProtocolSession.ts`)
  - Helpers (not deployed triggers): `daySources.ts`, `derivations.ts`, `cache.ts` (`invalidateDerivedCache`, `getDerivedCache`, `setDerivedCache`)

## Commands

Run from repo root (Node `>=22 <23`, pnpm `>=9 <10`):

| Command | Action |
|---|---|
| `pnpm build:shared` | Build `@cognitrack/shared` (always run first) |
| `pnpm build:core` | Build `shared`, `api-client`, and `sync-engine` |
| `pnpm build:functions` | Build `shared` and `functions` |
| `pnpm build:all` | Build core, `functions`, and `@cognitrack/desktop` |
| `pnpm test` | Build core, then run Jest (`shared`), `api-client`, `sync-engine`, Vitest (`functions`), and desktop `test:account` |
| `pnpm dev:desktop` | Build core and start `@cognitrack/desktop` dev mode (rebuilds native SQLite for Electron) |
| `pnpm dev:functions` | Watch-compile Cloud Functions |
| `pnpm emulators` | Start Firebase emulators (Auth, Functions, Firestore, UI) |
| `pnpm deploy:functions` | `firebase deploy --only functions` |
| `pnpm deploy:firestore` | `firebase deploy --only firestore` |

CI contract check (from `.github/workflows/ci.yml`):
- `node scripts/generate-derived-fixture.cjs | diff -u scripts/fixtures/derived-day-v4b.json -`
- Emulator smokes run against `--project demo-cognitrack` (`scripts/smoke-derived-day-emulator.cjs`, `scripts/smoke-phone-schema-emulator.cjs`, `scripts/smoke-derived-trigger-emulator.cjs`).

> Run `pnpm test` (Node ABI) **before** `pnpm --filter @cognitrack/desktop rebuild-natives` (Electron ABI).

## Safety Rules

- NEVER run `rm -rf` without explicit confirmation.
- NEVER run `firebase deploy` without specifying `--only`.
- NEVER modify `firestore.rules` or `firebase.json` without showing the diff first.
- NEVER commit with `git commit -a` — always show staged files first.
- Always run `pnpm build:shared` (or `pnpm build:core`) before building downstream packages.
- Always test rules/functions against local emulators before any deploy.
- Never commit `.env` files, real Firebase credentials, or plaintext timeline uploads.
