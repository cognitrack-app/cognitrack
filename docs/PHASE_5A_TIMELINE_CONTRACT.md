# Phase 5A — local observed activity timeline

Verified 2026-12-23. This is a calculation and wire-shaped data contract, not a released collector or sync feature.

## Baselines

- Core main: `242ddb69b1d4203c9a2d81ce2fb5fe80cf8b59ad`.
- Mobile main: `efb8f54fb055a9583a6601fc1f3b1d14c4340520`.
- Core PRs #21 and #22 and mobile PR #11 were merged.
- No changes to existing capture, scalar metrics, Firebase rules/functions, database schemas, UI or deployment.

## Scope and invariants

The TypeScript implementation is `packages/shared/src/metrics/activityTimeline.ts`; the mirrored Dart implementation is `lib/core/metrics/activity_timeline.dart` in cognitrack-mobile. Both use a strict v1 snapshot containing installation ID, phone/desktop class, absolute UTC millisecond window, positive monotonic revision, nullable worst-case clock uncertainty and half-open active/inactive spans.

- Spans are observed activity evidence, not proof of human attention. Gaps are unknown, never inferred inactivity. No app, tab, URL, title, pixel, content or account field is included in the snapshot.
- A snapshot must use a coherent clock basis; adjacent same-state observations can be joined only on that basis. Capture must not join observations across discontinuities. The producer must supply a conservative error envelope for endpoints, including capture/sampling uncertainty if known; otherwise alignment is unavailable. Future capture integration must preserve valid boundary evidence near window edges, not silently clip potentially overlapping evidence before normalization.
- Reject extra fields, invalid intervals/revisions, contradictory overlaps, mismatched device registrations and windows. Canonicalize same-state overlapping/adjacent spans. Limits: 26-hour explicit window (including 25-hour DST days), 32 expected devices, 128 input snapshots, 50,000 spans per snapshot and 200,000 total input spans. These are engineering guards, not guarantees of the future storage or network limits.
- Latest revision replaces the entire snapshot for its device and window. Identical current-revision replay is idempotent; stale revisions are ignored; conflicting current revisions fail closed. Selection over a batch considers the highest revision first. This is pure replay logic, not persisted ordering or authentication.
- Sum per-device active duration separately from union across all devices. Phone/desktop overlap is the intersection of each device-class union, never the sum of pairwise intersections. Example: two devices with 30 and 40 minutes of observed activity and 10 minutes overlap have 70 device-minutes, 60 unique minutes, 10 simultaneous minutes.
- Erode/dilate active spans by supplied uncertainty and clip the bounds to the explicit window. Lower/upper bounds bracket **the supplied observations**, not total activity in missing periods. Report observation coverage for each expected device. Joint results are unavailable if any expected device is absent, unaligned or has no observations. A recorded inactive interval can support zero observed activity; missing records cannot.
- Handoffs are conservative candidates: adjacent observed stop/start on different installations, definite temporal order within a caller-supplied gap (0–60 seconds), positive activity evidence, source/destination inactive evidence, and all other expected devices definitely inactive during the handoff. Ambiguous concurrent events, ties of three or more boundaries and gaps are not counted. Phone-to-desktop candidates are a subset. No default threshold has been selected for the product.
- Clock conversion accepts a timestamp sampled during an authenticated round trip, declared server error and hardware drift bounds, one monotonic clock era, and explicit RTT/age limits. The epoch estimate uses the integer midpoint; uncertainty conservatively adds outward-rounded half RTT, server error, accumulated drift and one millisecond of integer rounding. Reject unsupported/expired samples and unknown server accuracy; do not retrospectively align historical wall-clock timestamps using upload time. A real time authority, error bound, discontinuity handling and calibration protocol are not supplied by this module.

## Privacy and integration plan

The user selected local-first encrypted interval exchange. Installation identifiers are pseudonymous rather than guaranteed anonymous, and a cloud relay may still observe account/routing, ciphertext size and transmission timing metadata. Do not send plaintext timelines or introduce new cloud writes in Phase 5A. Neither transport encryption nor end-to-end encryption is implemented here.

1. **5B — native capture and durable local replay.** Establish proven collection semantics on macOS/Windows and Android; record activity/idle/suspend/permission gaps without fabricating coverage. Prove time provenance, bounds, clock-era reset, UTC window boundaries and a validated time reference. Persist snapshots, monotonic revisions and outbox atomically, isolate accounts, exercise crash/restart and offline retries. Keep iOS unavailable for interval metrics until supported native evidence is proven on a real device; aggregate-only Screen Time is not a substitute.
2. **5C — cryptographic device sync.** Review the threat model, explicit opt-in, authenticated device enrollment/pairing, key storage, rotation, revocation, recovery and multi-account separation. Select a maintained reviewed cryptographic implementation, authenticated envelope binding schema, account, installation, window and revision; enforce ciphertext size, replay, retention/deletion and security rules. No custom cryptography. Verify security and interoperability before enabling a new cloud route.
3. **5D — local fusion and offline integration.** Sync ciphertext only, authenticate/decrypt locally, validate and apply atomic replay, handle gaps and unavailable devices, calculate exact/bounded observations, keep derived metrics local unless separately authorized. Test multi-device order/duplication, offline delivery, restarts, key revocation, corrupted/tampered messages and actual native permissions/lifecycle on target devices. Verify that legacy screen time and load scores are unchanged.
4. Only after these gates, decide metric thresholds and whether to incorporate the new observations in the behavioral load score. This is not a clinically validated measure of neural load. UI follows the core work.

## Verification

- `pnpm build:all` and `pnpm test`: exit 0.
- Shared Jest 137/137 (39 new timeline tests); api-client 9/9; sync-engine 14/14; functions 37/37; desktop 46/46. Total 243/243.
- Mobile analyzer clean; Flutter tests 164/164 (39 new timeline tests). For the offline local tester, a temporary uncommitted pubspec native SQLite hook pointed to local test SQLite; original pubspec restored byte-for-byte before commit. No dependency changes.
- The mirrored JSON fixture is byte identical (SHA-256 `c5d39c65c7c5dc74c42c1b368e953ab247f1b4773091906979489fbd85b9daa2`). Tests include DST-sized windows, invalid data, duplicate/out-of-order and conflicting revisions, unknown vs inactive, two-phone and three-device deduplication, overlapping and sequential use, cross-device boundaries, clock expiry/reboot/drift/rounding and input limits. Each implementation also independently compares bounds to a per-millisecond oracle across 64 generated timelines and enumerated clock offsets.
- Red/green iteration caught integer precision, integral JSON decimal parity, aggregate limit and odd RTT outward-rounding regressions; regression tests included.
- Not verified by this module: live capture, new native builds/entitlements, actual clock authority, physical-device cross-platform sync, encrypted transport, persistent replay, or production feature readiness. Local tests do not establish device accuracy or security.
