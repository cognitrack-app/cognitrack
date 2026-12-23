# Phase 5B.1 — durable local timeline journal

Verified 2026-12-23. This is the persistence gate within Phase 5B, not a live timeline producer, a time authority or encrypted sync.

## Baselines

- Core main `33b3a84cdeaff63a06fff8f71f91693dae9730c6` (merged #23).
- Mobile main `9b6da30eca4d4b351deb0150a560a8e3648a8736` (merged #12).
- Phase 5A core Linux CI succeeded on push and PR; the macOS smoke jobs were cancelled. No claim that those macOS jobs passed.

## Contract and architecture

- `apps/desktop/src/electron/main/activitySnapshotJournal.ts` is exposed only through authenticated account storage. Existing `AccountLease.databaseDirectory` scopes by UID and installation; every journal operation checks the current lease. The mobile equivalent uses `SQLiteStore.forAccount` and `AccountSession`. The unowned legacy and signed-out stores cannot access the journal.
- SQLite table `activity_snapshots`: one complete validated v1 snapshot per fixed UTC calendar day (24h, half-open). This fixed partition avoids overlapping durable keys and local-time/DST ambiguity. Reporting windows may later be assembled from multiple UTC storage days; Phase 5A's explicit-window math is unchanged. Capture must resolve uncertainty at day boundaries rather than prematurely trimming evidence.
- The row is both current snapshot and pending outbox state. Initial revision 1; each new complete replacement must be exactly the previous revision plus one. Read/validate and conditional replacement occur in one write transaction. Same-revision equivalent content is an idempotent no-op, even after acknowledgement; stale, conflicting or skipped local revisions fail. This local CAS policy is intentionally stricter than the Phase 5A remote replay selector.
- Validate v1 shape, local installation, platform family and day partition before insertion. Check existing row/key/revision against decoded payload before replacement. The journal stores only pseudonymous activity intervals; no application, URL, title or tab data. Pending reads have a bounded page size (default 4, maximum 8), oldest UTC day first.
- Acknowledgement updates only the exact pending revision. If revision N+1 supersedes N while a future sender works, ack(N) cannot clear N+1. Acknowledgement is not proof of actual delivery at this layer. Future authorized transport must bind it to a successfully authenticated delivery.
- Desktop adds the empty table when opening an authenticated profile. Mobile schema v5 creates it on new databases and upgrades existing v1–v4 databases through their existing migration paths. No legacy raw events, scalar payloads, manual sessions, or sync tables are backfilled to produce interval snapshots.
- The app currently opens the journal schema but has no production snapshot writer, peer reader, transport or acknowledgement caller. No extra cloud writes, metrics, permission requests, or UI changes. No change to existing dependencies or SQLite WAL/synchronous settings. SQLite transactions and restart replay have been exercised; sudden power-loss durability, disk restoration, and physical-device behavior have not been established.

## Verified evidence

- `pnpm build:all` and `pnpm test`: exit 0. Shared 137/137, api-client 9/9, sync-engine 14/14, functions 37/37, desktop 53/53; total 250/250 (7 new desktop journal tests).
- Mobile analyzer clean, 172/172 Flutter tests (8 new journal tests). Offline local SQLite hook used only in the working tree; restored pubspec byte-for-byte before commit.
- Real SQLite tests cover close/reopen, stale acknowledgements, sequential revision CAS, identical retries, conflicting revisions, invalid fields/device/day, account retirement, bounded ordering, migration, injected SQL write failure, malformed persisted row replacement, and concurrent mobile producers. The first implementation failed the corrupt-row replacement regression in both languages; validating the old payload in the write transaction fixed it. Full suites rerun afterwards.
- An ad hoc direct invocation with host Node 26 failed to load the Node 22 native SQLite ABI; the supported pnpm test runner then reproduced the corruption regression and passed the full suite after the fix. No runtime or dependency change was needed.
- No native build or physical-device test was performed for this persistence-only PR.

## Next gates within 5B (before enabling a producer)

### 5B.2 — prove clock and observation provenance

1. Desktop: inspect `activeWindowTracker.ts` and native power/idle APIs on the supported OS versions. Keep current raw app metrics intact. Record monotonic observation brackets, capture-latency bounds and clock-era changes for a new timeline source. A valid poll does not prove uninterrupted attention between polls; quantify the policy-defined activity and state boundaries, mark ambiguous periods unknown. Check lock, sleep, sampling gaps, wall-clock jumps, app lifecycle, permission loss and account retirement.
2. Android: `UsageTimeline.kt`, `UsageStatsPlugin.kt`, `OwnedUsageBuffer.kt`, `UsageStatsCollector` and `AccountCapture` currently deliver elapsed durations ending at epoch timestamps, not proven monotonic-clock-qualified events. Use native monotonic timing for observations and evidence of the mapping at collection time; reject any historic intervals whose mapping cannot be established. Do not equate upload time with capture time. Screen-state gaps, multi-window estimates, late events and permissions need explicit evidence and native/physical tests.
3. iOS: existing Screen Time authorization is not timestamp-level ingestion. Apple's device activity report extension has privacy restrictions; segment duration is not a continuous sequence of exact active intervals. Validate current eligible APIs, distribution entitlements and real-device behavior before enabling an iOS source. Unsupported sources must remain unavailable.
4. Select and verify a time authority with a defensible accuracy bound before connecting Phase 5A's alignment function to live timestamps. An authenticated server timestamp alone is not evidence of its accuracy. Re-anchor after discontinuity and propagate sampling uncertainty in addition to clock uncertainty. Reconcile UTC midnight boundaries, never normalize across incompatible clock eras.
5. Official platform reference checks: [Electron powerMonitor](https://www.electronjs.org/docs/latest/api/power-monitor), [Android UsageEvents.Event](https://developer.android.com/reference/android/app/usage/UsageEvents.Event), [Android SystemClock](https://developer.android.com/reference/android/os/SystemClock), [Apple DeviceActivityReport](https://developer.apple.com/documentation/deviceactivity/deviceactivityreport), [Apple ActivitySegment.totalActivityDuration](https://developer.apple.com/documentation/deviceactivity/deviceactivitydata/activitysegment/totalactivityduration). These references inform the next implementation; they are not physical-device test evidence.

### 5B.3 — integrate the native producer and durable replay

- First define opt-in/disable and retention/deletion policy consistent with local raw-data privacy, including offline expiry, installation/reset and account logout. Do not activate the journal writer until retention is implemented and tested. Journal currently has no automatic expiry because no production writer is connected; deleting pending rows without preventing revision reuse is unsafe for the later encrypted protocol.
- Atomically persist capture checkpoints and snapshots with the native buffer acknowledgement boundary, recover from process termination and delayed/replayed native events, and verify idempotence across restarts. Device identity and revision generations must prevent reuse after database restore/reinstall, and future transport must not rely on WAL NORMAL as a hard power-loss guarantee.
- Native capture integration must prove each source and use the explicit unknown/unavailable status instead of inferred zero or fake alignment. Physical macOS/Windows/Android and capability-gated iOS validation remains required.
- Phase 5C secure pairing and encrypted exchange and 5D peer fusion remain separate modules. No plaintext timeline leaves a device under the user's selected local-first approach.
