# Phase 5B.3F — measurement integrity

Based on core `bf7a489` and mobile `ee05e2e`. This is a local reporting contract for the seven interval metrics. No UI, scalar score, capture permission, storage format, cloud rule or transport activation changes.

## Reading a report

Use `ActivityReplay.calculate(utcDayStartMs, maxGapMs).integrity` for one UTC day or `calculateLocalDay(date, timeZone, maxGapMs)` for a named civil day. Await the mobile calls. The pure entry points are `measureActivityTimeline` and `measureLocalDay`. Existing callers of `aggregateActivityTimeline` retain the original shape. Legacy `observed` values describe supplied observations only. Never display their zero counts as proof of all-day inactivity or the absence of handoffs.

- The report carries its version, absolute half-open window, handoff gap policy and UTC partitions. Each partition lists the expected installations, snapshot versions and revisions, clock uncertainty, evidence status and duration bounds. A missing replacement, an empty or out-of-slice replacement, an unaligned clock and aligned evidence have distinct statuses. A source's active and inactive fields describe observed intervals. Gaps remain unknown.
- For each state, shrink both endpoints by the uncertainty to find certain evidence and expand them for possible evidence. Clip to the partition, then union. Independent v2 brackets stay separate through projection. Uncertain active and inactive ranges can overlap. Do not sum their upper bounds.
- `jointCoverageMs` intersects coverage across every expected installation. `jointUnknownMs` is the complementary range with bounds reversed. `phoneDesktopCoverageMs` intersects the phone union and desktop union. Thus two phones and a desktop can give 15 ms of class coverage but only 5 ms common to all three.
- Each metric supplies its method, value, availability, confidence and reason. Complete/exact means the evidence fixes that metric even if other metrics remain partial. Partial/bounded gives an inclusive range. Partial/minimum gives a count of qualified pairs with possible additional pairs. Unavailable/none has a null value and an explanation. Confidence is a logical statement about the inputs, with no probability or medical interpretation.

## How to reproduce a value

Let W be the duration of the entire requested window. For a group of installations, certain activity is the union of their certain active spans. Certain inactivity is the intersection of their certain inactive spans. Lengths below are in milliseconds.

| Metric | Calculation |
| --- | --- |
| Device time | Sum certain active time per installation for the lower bound. Sum W minus certain inactive time per installation for the upper bound. Concurrent use counts once per installation. |
| Unique, phone and desktop active time | Use all devices or the requested class. Lower is the length of group activity. Upper is W minus the length of group inactivity. |
| Phone and desktop overlap | Lower is the intersection of the two active unions. Upper is W minus the union of the two class inactivity sets. Require some certain simultaneous observation. |
| All and phone–desktop handoff candidates | Count adjacent ordered v1 stops and starts on distinct installations, optionally across classes. Require positive activity, proven ordering within the configured maximum gap under clock uncertainty and continuous definite inactivity through the gap on other devices. |

An expected installation with no usable evidence anywhere in a requested group blocks that group's result. An independently observed class can still report. Uncertainty alone cannot establish coverage. A duration is confirmed zero only if the metric is available and both bounds are zero. With five minutes of shared evidence showing no simultaneous activity in a ten-minute window and five minutes completely unseen, overlap is 0–5 minutes. With the same individual totals but disjoint coverage, overlap is unavailable.

Independent v2 brackets do not establish transitions. Do not infer a handoff across an unproven UTC seam. With incomplete coverage, an ambiguous tie or a seam, retain provable within-partition pairs as a minimum, otherwise return null. Exact zero requires sufficient continuous evidence. A candidate establishes a device transition under this definition. It cannot establish a person's attention or neural load.

## Calendar and replay

Supply a canonical IANA zone name or UTC. Start and end are resolved separately. The local date may include a skipped midnight or repeated hour. Skipped dates, dates split into disjoint pieces by a rollback, out-of-range dates and windows longer than 26 hours are rejected. The caller must choose the reporting zone. The calculation does not infer a travel itinerary. Node uses Intl and Dart uses timezone 0.10.1, promoted to a direct dependency at the existing lockfile version. Calendar parity requires compatible zone data. Compare the resolved UTC bounds when updating either runtime.

Replay reads the intersecting UTC revisions under one account transaction. A correction replaces its source day. Missing portions of neighboring UTC days remain unknown. SQLite tests verify that reopening preserves a complete day and that a late withdrawal of the preceding UTC day's contribution restores exactly one unknown hour in Copenhagen.

## Verification

- Core ran `pnpm build:all` and `pnpm test` with synthetic build configuration. All 429 tests passed across shared (283), API client (9), sync engine (14), functions (37) and desktop (86). The generated derived-day fixture was unchanged.
- Mobile ran an offline lockfile-enforced dependency resolution, clean Flutter analysis and 338 passing tests. Local Flutter runs used a temporary system SQLite hook removed after each run. Android source smoke tests and SDK 36 Kotlin compilation passed. The Swift authorization file passed iOS SDK typechecking.
- From mobile with `COGNITRACK_CORE` set to the absolute path of the built core checkout, run `flutter test tool/measurement_parity_test.dart`. It checks fixture identity, 21 original cases, 2,916 combinations of evidence and clock uncertainty, and 11 calendar windows against Node. Both standard suites also test invalid dates, unknown zones and disjoint dates.
- Run `flutter test tool/peer_interop_test.dart` with the same setting and a Node-compatible SQLite build. The separate processes compared full replay reports over loopback after corrections, tampering, lost acknowledgement, reopen and retry. A separate local stress run passed 603 replacements, 603 duplicate producer retries, 86 reopens, 704 sends and 24 three-way reconciliations.
- Additional local checks compared full reports for 3,000 seeded timelines and 21 original cases under different host zones. A Python millisecond grid independently verified joint bounds and available duration ranges for all 3,000. Python zoneinfo matched both runtimes for 2,190 local days across six zones in 2026. A second TypeScript–Dart comparison matched 554 zone names on five dates. These are sampled checks, separate from the checked-in parity test.

No physical capture, power-loss, production pairing or live clock accuracy claims follow from these tests. The iOS interval gate stays closed. Hardware verification and the existing production activation gates still apply.
