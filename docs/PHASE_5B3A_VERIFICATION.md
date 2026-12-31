# Phase 5B.3A — reviewed evidence contract and capture preview

2026-12-28. Core base: reviewed Phase 5B.2 commit `11eca2609cb2469cf12d7e418d49fc2460deac72` (PR #26, still open at verification). Paired mobile base: merged main `acde2a998fab261c94377a7a95c6610a3de1998f` (PR #15). This is a dependent change, not a replacement of the prior review fixes.

## Corrections
- Strict eleven-field capability record: finite platform/mode/clock/tier/background combinations and a closed, state-consistent reason vocabulary. Missing, extra, duplicate, privacy-bearing, contradictory and self-certifying reports fail closed.
- Runtime permission alone is not capture health. Android is unavailable before an actual successful poll, estimated for healthy legacy capture or opt-in dual-source preview, unavailable when capture is disabled (no deferred-history collector exists). No platform claims verified cross-device intervals, overlap or live transitions in this phase.
- Android `monotonic-mapped` is unaligned, even with a verified anchor. `device-state-interactive` remains unknown user activity. iOS qualification stays unconditionally unavailable. The synthetic direct monotonic-bracket fixtures demonstrate mathematical alignment, not Android hardware capability.
- The mobile preview performs bounded whole-window replay with explicit replacements, including empty corrections. Ambiguous equal timestamps and lost history fail closed. No durable buffer, cloud upload, encryption protocol, peer calibration or timeline consumption is introduced. Legacy scalar metrics and derived fixture are unchanged.
- No changes to the previously reviewed alignment/aggregation math, Firestore schema/rules, desktop capture code or dependencies.

## Locally verified
- Node 22.18.0 / pnpm 9.15.9: `pnpm test` passed **330 tests** (shared 207, API client 9, sync-engine 14, functions 37, desktop 63). `pnpm build:all` passed using the existing CI's synthetic public build variables. The separately generated derived day v4b fixture diff was empty.
- Re-ran the nine independent Phase 5B.2 audit probes against the final compiled artifacts: **0/9 regressions reproduced** (the reason probe now recognizes the expected strict parser rejection).
- Both paired fixture files match byte-for-byte:
  - clock-provenance-v1.json: SHA-256 `730935c33922ffbfa586ea1c8e91f05c3dda7c520aa9a57d3f70aa4641bcf9b8` (supersedes the historical Phase 5B.2 fixture checksum; only one valid synthetic Android observation changes to bracketed rather than wall-projected).
  - evidence-contract-v1.json: SHA-256 `ad692b68a128e733e137e72a21c3f63fd69c00f5ff4925c4b0ec72077270c1fc`.
- See the paired mobile verification report for full Dart suite, SDK compilation and Kotlin smoke evidence.

## Gates / merge order
Core #26 must land first. The core change is stacked on the reviewed #26 head. Once #26 is merged, confirm/retarget this PR to main and require green CI for the final commit. Physical macOS/Windows/Android/iOS behavior, Play specialUse approval, time authority, continuous transition evidence, durable encrypted replay, and true cross-device overlap remain separate gates. No production timeline synchronization is enabled. Historical verification reports remain historical rather than silently rewritten.
