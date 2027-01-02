# Phase 5C.1 — Measurement runtime

Integration review on 2 January 2027, based on core main `a8424c1` and mobile main `07d09b0`. These bases include the merged Phase 5B work. The original desktop and Android feature branches diverged after 5C.1. The integration includes both without replaying older capture and clock patches.

## Runtime guarantees

- TypeScript and Dart share the state table, account checks, health fields and envelope contract in `measurement-runtime-v1.json`. Both versions support the optional correction marker `replacesFromMonoMs`.
- A failed capture attachment returns to the waiting state. Suspension, clock invalidation and permission loss fence in-flight reads and calibration callbacks. Regrant or resume requires a current account and active clock era before reporting synchronized observations.
- Batch qualification uses the existing clock and observation algorithms. A failed or empty commit cannot advance the accepted sequence or revision. The store receives the producer sequence and any correction marker.
- After a successful commit, a failed acknowledgement is retried separately. An upload removes only the prefix it successfully published. A later commit remains queued.
- Clear account-specific state on logout and ignore callbacks from a retired account. Health and diagnostics use bounded reason codes.

## Verification

Run the following with the repository dependencies installed.

| Check | Local result |
| --- | --- |
| Core `pnpm build:all` and `pnpm test` with Node 22.18.0 | Build passed. Shared 332, API client 9, sync engine 14, functions 37, desktop 121. Total 513 passed. |
| Regenerate `derived-day-v4b.json` | Identical to the tracked fixture |
| Mobile `flutter analyze` and `flutter test` | No analyzer issues. 404 tests passed. |
| Compare runtime fixtures | Identical SHA-256 `e65dec3d84e71310c1b5e2735c2d94e27bf613eb8ab22b903455ddfd779e04b7` |
| Mobile `tool/peer_interop_test.dart` and `tool/measurement_parity_test.dart` with COGNITRACK_CORE set to the built core checkout | Both passed separately from the Flutter suite |

The local run used cached dependencies and synthetic desktop Firebase settings. Flutter tests used system SQLite via a temporary native-assets override. Dependency manifests and lockfiles are unchanged.

## Boundary of the result

The coordinator uses injected ports. The closed-loop runtime tests simulate clock authority, persistence failures and transport. The separate interoperability tests exercise the existing peer and reporting implementations. They do not prove that app startup connects these components. Live pairing, synchronized capture, retention enforcement and crash-safe commit deduplication through production runtime adapters remain unverified. No automatic startup, raw activity upload, UI change or score change is enabled.
