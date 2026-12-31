# Phase 5B.3B · Relative peer clock synchronization

31 December 2026. Core base `85fd684` (merged #26). Core #27 merged into the old #26 branch after #26 reached main. The first commit here restores #27 from `aa4e3c5` with an identical tree. The paired mobile base is `ade20b6` (merged #16). The Phase 5B.3A verification document describes the earlier revision.

## Paired capture corrections

- A diagnostic reason on an active or inactive interval disqualifies that interval. Five new paired fixtures cover contradictory state and permission evidence.
- A missed wake previously generated a 340-second break. The tracker allows the service's two-second query lag to deliver a real wake, then discards an unconfirmed block. Tests preserve a genuine 311-second break and reject the late wake one millisecond past the deadline.
- A synchronous restart failure now suspends the current grant. A retry in the same process, account and session can still read outstanding rows. A stale grant cannot suspend its replacement. This does not restore rows across process death.

## Clock contract

Use one `PeerClockSession` per authenticated connection and ordered pair of clock eras. The caller must bind the peer installation, fresh opaque session ID and both era IDs to the authenticated connection. The local sample callback must check that binding on every read and return null on retirement. Feed the session only authenticated, decoded messages. Wire IDs correlate requests. They cannot establish trust. There is no network listener, pairing implementation, background upload, cloud schema change or default-on runtime path here.

The request carries the version, ephemeral session ID, two era IDs and sequence. The reply adds peer receive and send ticks. Local send and receive ticks stay local. The account scope, account session token, installation ID and activity data are absent from both messages.

For each exchange, local send precedes peer receipt and local receive follows peer send. The code intersects the resulting offset bounds over up to eight fresh samples. Each bound includes timestamp uncertainty and outward-rounded relative drift over the requested span. The caller supplies bounds for both clocks. No product defaults are assumed. A new request supersedes a pending one. Disjoint bounds, a peer rollback, a local clock discontinuity or a changed binding retire the session. Expiry discards the old calibration while retaining the rollback guard.

`project` converts direct peer ticks into the local monotonic domain. `qualifyObservations` accepts an optional peer clock and requires the same installed, independently verified UTC anchor for the entire projected error range. The diagnostics include the additional peer clock uncertainty. Wall-only Android evidence, interactive state and iOS aggregates remain ineligible.

## Local verification

- Node 22.18.0 and pnpm 9.15.9. The full workspace build with synthetic public CI variables passed. All 365 tests passed across shared (242), API client (9), sync engine (14), functions (37) and desktop (63). The generated derived-day v4b fixture matched. None of nine earlier regression probes reproduced.
- The independent affine model in `peerClock.test.ts` exercised 10,000 sessions, 75,128 exchanges and 20,000 endpoints with varying delays, processing times, relative rates, tick magnitudes and history eviction. Every tested endpoint fell inside the predicted error bounds. The simulation assumes the stated clock and timestamp bounds hold.

## Paired mobile verification

- Flutter analysis reported no issues. All 280 Flutter tests passed, including 29 peer-clock tests. The local test run used the existing cached macOS SQLite 3.3.1 library with a temporary system hook. The manifest and lockfile are unchanged. CI uses the normal hook.
- All five Kotlin/JVM smoke entry points passed from source. All 14 Android Kotlin sources compiled against SDK 36, cached dependencies and generated resources. The iOS authorization probe typechecked with warnings treated as errors.
- Synthetic Kotlin output matched across Dart and TypeScript for 32 capability cases and 13 qualification scenarios. A separate local process test exchanged JSON in both directions. The same synthetic 100 ms overlap gave bounds of 40–136 ms in both directions.
- Seven synthetic scalar events passed through a mocked channel, SQLite, a failed write, retry and a mocked Firestore transaction. Totals were 89,500 ms active, one switch, one pickup and one six-minute break.
- The APK job builds live and demo debug packages using temporary synthetic Google services settings. Consult the CI run for the final commit for packaging status. No signed release or physical device was tested.

## Paired fixture SHA-256

| File | SHA-256 |
| --- | --- |
| peer-clock-v1.json | dab82da646a291daee1d17196e3848aa85f2eebbd9b912ccf5e456f68090da13 |
| clock-provenance-v1.json | 43b80c54e6d69c442ce97d0c570ea8702ce32f3441227950ef48d39962a48a63 |
| evidence-contract-v1.json | ad692b68a128e733e137e72a21c3f63fd69c00f5ff4925c4b0ec72077270c1fc |

Live time calibration, physical-device measurement, trustworthy transition capture, encrypted device transport, durable correction replay, Play review and iOS hardware evidence remain separate gates. The synthetic timing results do not establish simultaneous device use by a person.
