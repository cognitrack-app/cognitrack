# Phase 5C.2 — Desktop capture integration

Local verification on 2 January 2027 against the integrated Phase 5C.1 and 5C.3 runtime.

## Data path

1. The opt-in wiring attaches an observer to the existing active-window tracker. It takes the generation before the asynchronous poll. The callback carries timing, idle state and foreground presence. It excludes names, URLs and window titles.
2. The capture adapter rejects stale generations, tracks uncertainty and splits observations at lifecycle boundaries. It clears old buffered spans on resume before a new clock era can label them. The in-memory buffer is capped at 512 observations. Overflow contributes to the unknown coverage estimate.
3. The merged Phase 5B live transition window remains in place. Poll and delayed browser diagnostics are handled separately by `PollTransitionDiagnostics`. Browser notification receipt alone cannot establish user activity or a confirmed handoff.
4. Qualified intervals reach the injected persistence port. A failed write is retried before later polls. The retry is in memory and ends on invalidation or session retirement. A process crash can lose uncommitted desktop observations.

## Evidence

The desktop TypeScript and renderer builds passed. The full desktop test command passed 121 tests, included in the Phase 5C.1 total. A targeted run of the integration, provenance, accuracy and live transition suites passed 64 tests. These runs overlap.

The tests cover simulated macOS and Windows timing, lock and sleep, stale polls, clock matching, acknowledgement ordering, failed storage, account changes and the exact observation key allowlist. One path uses the real tracker implementation with injected system data. It exercises tracker → adapter → runtime → test persistence.

No native Windows session, physical sleep cycle or live permission dialog was exercised. The application bootstrap does not automatically start this pipeline. A live time source, production persistence and transport adapters are required before rollout.
