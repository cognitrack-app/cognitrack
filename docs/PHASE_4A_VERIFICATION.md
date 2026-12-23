# Phase 4A — canonical server aggregation and atomic derived persistence

Date: 2026-12-23. Baseline: core main 143fbba65fcfe9bc03a9e53a9a88449708f7b09a
(merged PR #19); mobile main 2cd1c73ef76b08358e14c66149349f56688187bc (merged PR #9).
This module changes the core repository only. No UI, production deployments, live user data,
native mobile builds, Firebase dependency upgrades or capture rewrites.

## Verified changes

- daySources.ts is the common source-level aggregation for the daily merge, derivation, weekly
  summary and calibration. One resolved phone (Phase 3D selection) and all valid desktops
  contribute. Malformed desktop leaves do not contaminate valid sources. Never consume a stale
  server-computed combinedLoad as source input. Retain the existing 55% phone / 45% desktop
  weighted load policy when both are present; desktops are weighted by focused hours.
  A lone source retains its own score. Per-device switch counts are summed; the peak is the
  maximum reported switches/minute, not a joined event-stream peak.
- Hourly counts are exactly the sum of input bins when all source counts reconcile and IANA
  zones match. Legacy missing/inconsistent bins or incompatible zones yield an empty array
  and explicit coverage metadata; no count reconstruction from a scored load and no cap at 100.
  Local wall-clock bins are **not** an absolute timeline; DST folds/gaps and cross-zone joins
  cannot be reconstructed. High-load overlap is a shared hour-label heuristic, not simultaneity.
- Focus uses productive phone percentage / 100 and existing focused desktop time, summed as
  estimated device-minutes, not union minutes. Separate nullable phone/desktop device-hour
  fields and observed-device-hours (sum of available durations) are available in source_coverage.
  The legacy screen_time_hours_today field remains phone-only, for compatibility.
- Recorded qualifying break intervals are unioned (efficiency >= 40; inferred SLEEP excluded);
  no 16-hour time-off-screen extrapolation. Protocol-only days remain eligible for recovery
  reporting. Efficiency and recovery are model estimates, not physiological verification.
  Sleep is not measured; readiness recommendation is explicitly described as a model.
- History reads exactly the seven previous calendar dates, never future rows or a seventh
  available but nonmatching date. Date-labelled heatmap maps can be stored in Firestore;
  missing history is null. Legacy monthly/weekly numeric arrays still have zero placeholders;
  source_coverage.history_observed_dates denotes dates with source data.
- mergeAgentData and weekly backfill call a single transaction that reads the current session,
  exact seven historical session docs and current preferences, then atomically writes root
  merged fields and the server-owned derived document. Delayed trigger snapshots only supply
  durable structured-protocol migration, not metrics. The prior date-only incomplete cache is
  bypassed. Duplicate refresh changes no source document if merged fields are already current.
  source_revision stores the input Firestore snapshot updateTime; formula_version is 4a.1.
- Client rules now protect root server-computed fields as well as derived documents, and require
  the correct document date/UID on update. Admin writes continue normally. Calibration uses
  shared validation, requires seven eligible days with reconciled counters, and no longer
  substitutes eight active hours. Its high-load-hour denominator is still a modeled proxy.
- Weekly averaged load/debt/residue/focus and breach counts reuse the same source calculations;
  observed_days, hourly_switch_days, recovery_days, high_load_overlap_days expose denominators.

## Reproduction and evidence

Baseline: all six newly added focused regression cases failed before fixes (old focus/velocity,
desktop-only fallback, mixed zones, malformed device, uncapped switches). Final test suite:
92 shared + 9 API-client + 14 sync-engine + 21 Functions + 44 desktop = **180 passed**.
`pnpm build:all` passed using Node 22, pnpm 9 and synthetic Firebase settings.
No dependency changes. Tests now cover missing vs zero, exact history, multiple desktops,
protocol-only days, overlapping breaks, no-data day and calibration eligibility.
The deterministic one-hour/40%-productive phone plus one-hour-focused desktop fixture
returns 24 + 60 = 84 device-minutes, six switches (three each), hourly weighted load 58,
and zero invented recovery.

Live local Firebase Auth/Firestore emulators passed both smoke scripts:
```sh
pnpm build:functions
firebase emulators:exec --project demo-cognitrack --only auth,firestore \
  "node scripts/smoke-derived-day-emulator.cjs && node scripts/smoke-phone-schema-emulator.cjs"
```
Real owner writes, desktop-only and phone-only read models, old nested-array rejection,
13 switches after reordered/concurrent refresh, preservation of both source and protocol data,
exact historical date/fresh values, root immutability on duplicate refresh, wrong-date and
server-field rejection were checked. Existing Phase 3D cross-owner/per-device/mirror coverage passed.

The actual Functions emulator loaded the trigger definition, but worker startup failed with
Unix socket bind EPERM. A minimal Node Unix socket bind in /tmp reproduced EPERM.
**Actual event delivery is not locally confirmed.** Added a pinned Firebase CLI 15.12.0
and Java 21 CI gate running both smoke commands, including:
```sh
firebase emulators:exec --project demo-cognitrack --only auth,firestore,functions \
  "node scripts/smoke-derived-trigger-emulator.cjs"
```
This verifies client writes in both first-writer orders, subsequent updates, derived reads
and convergence without manually invoking the transaction. Require this gate to be green
before approving merge.

## Remaining Phase 4 / release gates

- 4B: wire desktop and mobile readers to the canonical derived document and version/coverage;
  distinguish unavailable from zero, label device-minutes vs union time, and avoid scientific
  or biometric claims. Reconcile all remaining legacy daily/history/readiness fields,
  model provenance, 30-day history, comparable baselines, automatic dependent-day
  refresh after late history and settings changes, and true sync receipt freshness.
  Existing clients are not yet bound to all fields of the derived read model.
- 4C: review local cognitive formulas (residue/time decay, sustained focus, carryover),
  version them and prove parity with Flutter/TypeScript fixtures. Calibration, sleep and
  readiness remain estimates or unavailable; no scientific validation claimed.
- Phase 5: exact active-interval overlap/handoffs, timestamp/coverage/privacy contract,
  multi-phone fusion semantics, iOS entitlements and actual ingestion, signed
  macOS/Windows/Android/iOS device validation. The 24-hour legacy bins cannot prove these.
- Deployment is separate: server rules/functions must deploy together to staging, and
  the existing Functions workspace dependency packaging / signed native releases must
  be verified. No production services were modified.
