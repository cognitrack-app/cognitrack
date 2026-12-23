# Phase 4B — canonical derived read model and history

Baseline: core main 155a4cc8455deef6e6b771fa3b4b15c3b8ac939a
(merged PR #20); paired mobile main 2cd1c73ef76b08358e14c66149349f56688187bc
(merged PR #9). Work is on isolated branches, not the user's Desktop checkout.

## Scope and invariants

- Both clients consume the same versioned, server-owned `users/{uid}/derived/{date}` projection. Desktop reads the current day from the server with an owner-bound IPC and refreshes on its existing 30-second interval or manual action. Neither uses the local desktop/phone model as a fallback for combined figures. Old raw metric endpoints remain for compatibility, not the tray's source.
- V4b.1 adds date-labelled `history_daily` (30 exact calendar dates, null for unobserved, 0 for observed zero). The numeric legacy arrays remain for old clients. The seven-day heatmap contains dated rows and marks missing/unaligned data null.
- Comparisons that require like-for-like history compare installation IDs, platform and timezone, not merely the number of devices. Percentage changes with a zero denominator are unavailable. The observed-source count is not a completeness or union-screen-time guarantee.
- Source receipt is the root agent-write `updatedAt` timestamp, not `lastUpdated` from the device and not `computed_at`. Rules require server request time for new/changed root updatedAt, retain compatibility for writes that omit it. Legacy receipts from before the rules cannot be retrospectively authenticated. It is the latest **recorded** receipt for a session, not a per-device freshness guarantee. Local upload queue status is independent of receipt age.
- Firestore transaction reads today's session, preferences and 29 exact prior daily documents; commits root summary and read model atomically. Source-only filtering avoids server-generated feedback loops. Historical source changes refresh existing dependent sessions up to 29 days later, not uncreated days. Preference writes refresh the bounded recent UTC calendar window (29 prior dates + UTC today + one date east of UTC).
- More reads are intentional (31 document reads per normal transaction including configuration; a historical change may fan out across up to 29 existing later days). Review real usage and cost in staging, especially for historical outbox bursts; no load or cost benchmark claimed.
- No new claim of simultaneous usage, union screen time, multi-phone fusion, physiological/clinical accuracy, iOS capture or new UI design. Those limitations remain as of 4A.

## Verification

- RED: three regression tests on pre-fix code reproduced missing monthly dates, different-installation comparison, device-timestamp-as-receipt. GREEN on 4B.
- Full `pnpm test`: 184 passed (shared 92, api-client 9, sync-engine 14, functions 24, desktop 45). `pnpm build:all` passed (all TS and desktop renderer); existing toolchain warnings do not indicate build failure.
- Local Auth + real Firestore emulator (demo project only): both smoke scripts passed, nine PASS groups in total. Tests check direct Admin transaction persistence, reordered concurrent input, exact 30-day history, dependency refresh, no future input to an earlier date, actual server timestamp and rejection of forged timestamp, owner query, server-owned write denial, phone-first/desktop-first and device-map preservation. Initial descending key query failed in emulator; replaced with bounded ascending query and reran successfully.
- Actual background Firestore Functions trigger test is a separate CI gate (existing local environment cannot start the Functions worker Unix-domain socket). CI smoke now checks both arrival orders, late source changes, preference recomputation, no future derived document and receipt policy. Wait for actual CI results before merge.
- Real synthetic cross-language fixture: `node scripts/generate-derived-fixture.cjs | diff -u scripts/fixtures/derived-day-v4b.json -` passes. It comes from compiled production derivation code, not independently invented wire data. Mobile's committed copy is byte-identical (SHA-256 f9876ae5b351276345c1ebca312164b30e6030dc1f8f804c24e8ef515c124837): 58% combined modeled load, 13 switches, 80% WM capacity and two observed device-hours; prior observed zero and missing dates distinguished.
- Desktop native/macOS startup and Windows installation not locally certified; defer actual startup smoke to macOS CI and packaged/device tests. No production credentials, deployment, or real user data used.

## Rollout

1. Merge paired PRs only after review/CI. Deploy **core rules and Functions first to staging**, verifying the actual triggers and the version 4b.1 documents under an authenticated test UID.
2. Existing derived documents from older versions are intentionally unavailable to new clients until recomputed. Fresh source writes, preference changes, and scheduled weekly backfill recompute applicable sessions. For users with no new activity, stage a controlled recent-session backfill (using `recomputeDerivedDay`, not rewriting source values) before client distribution. No production backfill has been run or authorized.
3. Deploy updated desktop/mobile together after server verification, test real account login, Android/macOS sync, offline reconnect, midnight rollover and account switch. Roll back clients before the server if needed; raw source fields remain additive/backward compatible.
4. Phase 4C: review/calibrate model formulas, scientific limitations and remaining metrics. Later phases address simultaneous-use measurement, two-phone fusion policy, real physical iOS/Android/macOS/Windows release gates and UI redesign.
