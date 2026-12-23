# Phase 4C — metric integrity and calculation provenance

## Scope and compatibility

This is an arithmetic and source-semantics repair, not a medical validation or a cross-device interval-fusion implementation. The agent calculation revision is `4c.1` (additive `cognitiveModelVersion` on new uploads). The read model records `metric_model_revision: '4c.1'` and the observed agent revisions in `source_coverage.agent_model_versions`. The existing `formula_version: '4b.1'` and agent schema version 2 remain unchanged; old queue items are not relabeled. Historical agents without a version are identified as `legacy-unknown`. Raw legacy fields are not migrated or rewritten.

### Changes

- Apply exponential residue decay exactly once per elapsed observation interval, including pickups. A measured active span advances the state to its end without creating a switch or inventing a focus reward. A measured inactivity interval of at least five minutes can earn the existing WM break gain at its observed end. Legacy idle markers and short intervals earn no gain. Keep fractional WM changes until report rounding. Same-time events are ordered consistently across TS/Dart.
- Remove elapsed-gap-based sustained-focus rewards and focus-depth switch-cost additions: a gap between events is not reliable evidence of continuously focused work. Existing public helper APIs remain for compatibility; a future model can introduce rewards based on verified uninterrupted intervals and explicit product calibration.
- Use the existing 55/45 phone/desktop index blend for raw debt too; retain a single source's full points. Multiple desktop indices are focused-duration-weighted, just as their load index is. This is a blend, not a sum of independent brains.
- Compute hourly volatility and the unitless switch intensity/noise index from actual hourly counts, not a five-minute peak multiplied by 60; missing/inconsistent hourly counts produce UNAVAILABLE/null. Keep the separately reported maximum per-agent five-minute rate in switches/minute.
- Count productive + tools for both phone and desktop focused device-minutes. Phone category percentages are rounded; device-minutes may overlap in time. Record observed tab-switch totals separately, with an explicit completeness indicator; absent or invalid per-installation bins are not treated as an observed zero. App and tab switches remain included in the existing total.
- Count the union of qualifying recorded inactivity/protocol intervals, independent of the guessed efficacy index. Exclude inferred sleep, nonpositive intervals, and idle intervals shorter than five minutes from daily/weekly evidence and live break reports. A single device's inactivity does not prove a person stopped using all devices.
- Period coefficients are inverse average positive hourly load, null for periods lacking a positive bin; they are not a physiological recovery measurement. Do not mix assumed overnight sleep carryover into observed daily metrics. Remove the scheduled dailyReset writer, while leaving any existing raw carryover fields intact.
- Comparable load/debt/residue history and calibration require matching installation, timezone, and agent model revision. Baseline uses counts per switching-active hour; at least seven comparable eligible days are needed. A newly observed revision with no switches is not calibrated using an older revision. The threshold cannot fall below baseline.
- Existing model weights, distance coefficients and normalization thresholds remain product heuristics. The `4c.1` projection may be recomputed over historical agent aggregates, but cannot recalculate their original local event histories.

## Verification (23 December 2026)

Isolated branch based on core Phase 4B head `6e69aaa768049d48a6888ed0cd7f8d2dbe86343b`. At review time GitHub core PR #21 was OPEN; this phase must be stacked until #21 merges, then retargeted to main and checks rerun. Companion mobile Phase 4B PR #10 is merged.

Fresh local checks:
- `pnpm build:all` — PASS (shared, API, sync, functions, Electron TypeScript + renderer).
- `pnpm test` — PASS: shared 98, API client 9, sync engine 14, Functions 37, desktop 46 (204 total).
- RED/GREEN regression runs: six engine cases, ten server arithmetic/aggregation cases, tab coverage, inferred-sleep presentation, short/zero-length break evidence, and revision-aware calibration. Desktop batch integration also verifies residue decay to the end of real sampled spans, switch count and version tag.
- Real compiled server projection regenerates byte-for-byte; fixture matches companion mobile test fixture. SHA-256: `a722a25ff1f03ba54ad4f42359ace764dd917d71e766978225515186b16dc735`.
- `git diff --check` — PASS.
- Local Auth/Firestore emulators started, but SDK metadata lookup caused the execution security reviewer to block the smoke run. No local persistence/rules PASS is claimed for this phase. Initial core CI passed persistence/rules, but caught two stale 4B focus-duration expectations in the actual trigger smoke (84 vs the corrected 90 device-minutes). The test now independently asserts phone-only 30, desktop-only 60, and both 90, along with version and tab coverage. Require a fresh successful run before merge. No production service was deployed or queried.
- Native Electron startup, real Windows/Apple/Android devices, and production deployment are not verified in this phase.

## Rollout and next gate

1. Merge Phase 4B core #21 once its checks are acceptable. Rebase or retarget Phase 4C to main and verify exact diff and CI.
2. Merge/deploy core before releasing updated agents. The removed scheduled `dailyReset` function must be explicitly retired in the intended environment through an approved deployment; removing its export does not by itself delete an already-deployed trigger. Do not delete historical user data. Confirm scheduled weekly recomputation and trigger projection, including null-valued fields, in staging.
3. Merge/release companion mobile after the core projection is verified. Existing agents remain readable; historical calculations are not silently relabeled.
4. Next phase: separately design privacy-preserving timestamped intervals and foreground transitions, account/device identity joining, clock offsets and uncertainty, coverage, duplicate delivery, simultaneous-use union/intersection, and true cross-device transition detection. Existing hourly co-load is **not** simultaneity; most-recent-phone selection is still in place. Physical device and distribution gates remain. No claim about measured neural load, physiological recovery or clinical validity is justified by these tests.
