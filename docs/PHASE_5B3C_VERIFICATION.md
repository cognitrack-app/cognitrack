# Phase 5B.3C — local transition capture and handoff evidence

Built on core 2b48f2c and mobile 0e748da. No UI, database migration, new permission, transport, upload, capability promotion or scalar metric change is required.

## What runs

- The desktop tracker records the bracket between the start of the previous poll and the end of the current poll for foreground app changes and crossings of the existing idle threshold. In between, other changes can go unseen. An accepted tab activation records the receipt and foreground check. The browser timestamp is never treated as a calibrated action time. Lock, suspend, missing observations, sample gaps and stop clear the preview.
- The Android foreground service registers screen-on, screen-off and user-present callbacks for the current capture grant. The existing usage poll contributes one history receipt per observed app switch. Several switches from a poll can share the same receipt time. The order describes local processing. The app does not infer a pickup, confirmed activity, inactivity or elapsed interaction time from these signals. Clock resets fence outstanding polls. A stale grant, missing access or unhealthy service cannot read the preview.
- The in-process desktop reader and the Android account-bound method channel return a replacement page. Read it as a momentary diagnostic. Repeated reads must not be added together. The random stream ID belongs to one preview and is unrelated to the installation and clock era. Sequence numbers can start above one after trimming. Each page contains at most 256 records from the last five minutes of monotonic time. Trimming happens on use. Missing records mean unknown coverage.
- No names, titles, package names, tab or window IDs, user IDs, session tokens or wall-clock times are in a preview. No preview is persisted or sent to a peer. Existing scalar storage and sync continue separately.

## What can support a handoff

The separate `qualifyConfirmedRun` API requires a trusted local adapter bound to the current account, installation, source and clock era. The adapter must keep the era sampled, supply a positive upper bound on endpoint error, and return null if continuity or ownership is uncertain. This is an in-process trust boundary. The validator cannot authenticate hardware or prove completeness from an array.

The adapter supplies a baseline at sequence one, alternating active and inactive transitions and an explicit closed marker. A shared transition has a single monotonic tick. Every span must survive the existing alignment checks, including independent UTC calibration and, for a peer, the bound peer clock. The entire run must remain inside the reporting window. Ambiguous duration, a gap, a missing marker or differing projections of the same boundary reject the run.

Only a complete correlated run produces a canonical v1 snapshot for the existing timeline solver. The solver checks the requested gap and other expected devices. An absent device makes the joint result unavailable. Independent v2 intervals still cannot produce handoffs. Neither live preview adapter meets the confirmed-run requirement. Production phone-to-desktop handoff measurement remains disabled.

## Checks on paired branches

- Node 22.18.0, workspace build with synthetic public CI values, 371 tests passed across shared (245), API client (9), sync engine (14), functions (37) and desktop (66). The generated derived-day v4b fixture matched. Desktop tests use injected foreground, idle and browser signals.
- Flutter analysis reported no issues and 284 tests passed. Local tests used the cached SQLite library through a temporary system hook. The package manifest and lockfile are unchanged.
- All six Kotlin smoke entry points passed from source. All 15 Android Kotlin sources compiled against SDK 36 with cached dependencies and generated resources. The existing iOS authorization probe typechecked with warnings treated as errors.
- Both peer-clock suites sweep every integer gap from −110 through 250 ms, including duplicate replay. With 14 and 26 ms uncertainty and a 200 ms maximum, only nominal gaps from 40 through 160 ms qualify. The independent overlap bounds are max(0, −gap − 40) and max(0, 40 − gap). These are synthetic inputs.
- A separate local comparison matched 200 Kotlin preview pages and 361 timeline results across TypeScript and Dart. The prior clock simulation passed 10,000 sessions and 75,128 exchanges. The mirrored live-transitions-v1.json SHA-256 is `a8bde7c553e2a116315ee1837a679dbf806026ee72acf6a81b85fc98fd10f8f2`.

## Release gates

Check the PR jobs for packaging and CI. Physical Android broadcast delivery, OEM background behavior, native desktop timing, continuous direct activity evidence, live calibration, peer authentication, encrypted transport and durable correction replay remain unverified or pending. iOS interval capture remains unavailable. Do not enable user-facing handoff counts from these diagnostics.
