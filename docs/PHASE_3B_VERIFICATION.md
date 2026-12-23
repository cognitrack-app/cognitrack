# Phase 3B — Opt-in desktop browser-tab capture

Verification date: 2026-12-23. Branch `repair/p03b-browser-tab-capture`; final base is remotely verified Phase 3A `a230effc82fa013f5e187d722bccc1e00c68d501`. Development began on `5709e7deac37a92676c8d7e4908210f0fff1bec0`; the replacement base differs only in the CI Python setup and Phase 3A verification document. The remote main was `6dae8a1b338d545ab6409c3a489e09670618009c` and Phase 2B was `6d7f729cb10be11a3498e6568289a35bf6a5ad5e`. Review against Phase 3A until its changes land in main; if earlier PRs are squash-merged or rebased, rebase only the Phase 3B commits onto the actual merged main and verify the resulting diff.

## What was repaired

Phase 3A captures the foreground application, not the active browser tab. Switching tabs in one foreground browser previously produced no tab-transition event. Phase 3B adds a separate opt-in browser source rather than inferring tabs from app names, window titles, URLs or screen pixels.

| Component | Change |
| --- | --- |
| `apps/browser-extension` | Manifest V3 extension for Chrome-family desktop browsers, consent/pairing popup, activation/focus listener, periodic baseline snapshots, session-scoped capability and sequence number. No raw browsing history, sites, broad tabs permission, screenshots or content scripts. |
| `browserProtocol.ts`, `browserBridge.ts` | Per-account ephemeral IPv4 loopback endpoint. One-use 256-bit pairing secret expires after 120 seconds; separate session capability bound to extension origin and selected browser family. Strict request/body/address/origin validation, replay/gap handling, account lease and disconnect checks. No account data read API. |
| `activeWindowTracker.ts`, `index.ts` | Desktop tray pairing/disconnect actions; bridge lifetime tied to signed-in account runtime. Fresh OS foreground and idle checks, account/generation validity and bounded latency before recording. Changing focus/window/pairing, missing messages, locked/paused state or unknown native observations break continuity. |
| `sqliteStore.ts`, `batchProcessor.ts` | Store zero-duration `tab-switch` and `tab-baseline` events using canonical browser app ID and desktop observation time only. Add nullable daily tab fields and existing dirty-day/outbox processing. Integrate verified tab transitions into the existing switch-state calculator without changing formula or adding screen duration. |
| `packages/shared` | Add optional `tabSwitches` / `hourlyTabSwitches` to existing desktop sync contract; add canonical Chrome/Edge/Brave process aliases. No Firebase schema-version, rules, dependency, lockfile, mobile code or dashboard visual changes. |

## Metric contract

- `totalSwitches` and `hourlySwitches` include both observed application transitions and observed same-window tab transitions on that desktop. `tabSwitches` and the 24-element `hourlyTabSwitches` give the tab component. Application switches = combined minus tab when tab metrics are present. Old app-only days/payloads remain valid.
- Absence of tab fields means there is no verified tab observation for that daily report, **not** zero tab switching. A verified baseline without a transition yields zero observed tab transitions, not proof of full-day coverage.
- Focus change, initial pairing, a different browser window, restart, pause/resume and a discontinuous sequence establish a baseline and do not inflate counts. Tab events have zero duration. `totalTimeMs`, `totalFocusedTime` and category duration continue to derive from Phase 3A app spans.
- Accepted transitions feed the same cognitive proxy and 5-minute switch velocity as app transitions. A test explicitly compares the output to the shared engine when given two tab transitions and one app transition; removing tab transitions from the engine input makes the assertion fail. No new clinical/neural-load measurement is established.
- Transient browser window/tab IDs, connection IDs, secrets, titles and URLs are not written to SQLite or Firestore. Browser host permission is only loopback (`http://127.0.0.1/*`, all ports). Local HTTP is not TLS; this does not defend against malicious software already running as the same OS user. Pairing code is placed on clipboard only by explicit tray action and is one-use/short-lived. The extension stores its capability in browser-session storage, not durable settings; desktop memory capabilities are revoked on sign-out/retirement or explicit disconnect.

## Verification results

| Check | Result |
| --- | --- |
| `pnpm test` | **141/141 passed**: shared 70, API client 9, sync engine 14, functions 5, desktop 43. There are 15 new tab-specific tests. |
| `pnpm build:all` | Passed core, functions, desktop main/preload and renderer builds with synthetic Firebase settings. Extension JS syntax checks passed. |
| Tab tests under actual Electron embedded Node runtime and native SQLite ABI | 15/15 passed (3 bridge + 4 extension client + 8 tab tracker). Phase 3A capture 18/18 and account isolation 10/10 also passed. |
| Native SQLite storage smoke | Passed. |
| Firebase Auth + Firestore emulators | Passed: production extension client against real localhost HTTP, injected Chrome API and native foreground/clock observations, local SQLite, batch, durable queue and real Firebase SDK/rules; exact 2 tabs + 1 app, hours and durations, logout isolation, A/B queue replay, registration and preservation of synthetic phone data. Synthetic Google credential flow also passed. Expected cross-account write denial verified. |
| Mutation check | Removing tab events from cognitive-engine input caused the focused-tab regression to fail (expected debt 6, actual 1.1); then restored, recompiled and reran successfully. |
| GUI desktop smoke | **Blocked**: Electron process aborted (`SIGABRT`) before a successful smoke result; same result reproduced on the unchanged Phase 3A source on this host. |
| Installed browser runtime | **Not verified**: isolated Chrome 159 launch aborted (`SIGABRT`) before extension service worker could be observed. Tests execute the real extension client and bridge with injected Chrome APIs/Origin, not installed Chrome, Edge or Brave. |

The 15 tests cover foreground and idle checks, duplicate events, baseline resets, window/pairing changes, lock and logout, stale native responses, privacy fields, exact counts, unchanged duration, optional coverage fields, app aliases, strict pairing and request schema, replay, origin/token rejection, actual loopback transport, service-worker sequence persistence, bounded overload and dropped-event recovery. The emulator used an isolated demo project, not production credentials or data.

## Reproduction

Use Node 22 and pnpm 9, and run Node tests before rebuilding native SQLite for Electron. Use the same synthetic Firebase environment as `docs/PHASE_3A_VERIFICATION.md`.

```sh
pnpm install --frozen-lockfile
pnpm build:all
pnpm test
node --test apps/desktop/tests/browserTabs.test.cjs apps/desktop/tests/browserBridge.test.cjs apps/desktop/tests/browserExtension.test.cjs
node --input-type=module --check < apps/browser-extension/background.js
node --input-type=module --check < apps/browser-extension/popup.js
node --check apps/browser-extension/client.mjs
firebase emulators:exec --project demo-cognitrack --only auth,firestore 'node apps/desktop/scripts/smoke-account-emulator.cjs'
pnpm --filter @cognitrack/desktop rebuild-natives
pnpm --filter @cognitrack/desktop smoke:storage
pnpm --filter @cognitrack/desktop smoke
```

## Mandatory installed-device acceptance before releasing this feature

1. On a working Mac (then Windows), launch a staging desktop build and sign into a disposable account. Open `chrome://extensions`, enable Developer mode, select **Load unpacked**, and choose the repository directory `apps/browser-extension`. For Edge and Brave repeat with `edge://extensions` and `brave://extensions`, respectively. No extension store distribution is configured. Verify that only loopback host access is requested and local-network access is allowed if the browser prompts for it.
2. From the CogniTrack tray choose **Copy browser pairing code**. Open the extension popup, select the actual browser and paste the code within 120 seconds. Check that the real browser can pair and deliver legitimate authenticated requests; a paired popup only denotes stored session credentials, not guaranteed connectivity. Re-pair after desktop restart/sign-out or complete browser restart.
3. Prepare three ordinary tabs A, B and C in one browser window. With the browser foreground, establish a baseline on A (focus or periodic snapshot). Switch to B, then C, leaving enough time for native foreground validation. Expect precisely two extra tab switches and two combined switches; no extra per-tab duration. Clicking C again must not add another switch. Confirm local daily and synced device payload values, hour buckets, and separate app-duration accounting. Test with the official Chrome, Edge and Brave releases on each OS rather than treating functional API fixtures as acceptance.
4. Open another window, switch to another application, return, lock/resume, pause/resume and unpair. Each interruption must establish a new baseline, not a fabricated switch. Test bursts and worker restart; unknown/dropped historical observations must never be replayed as current activity. Verify private windows are excluded.
5. Sign out while the browser is still paired. The old capability must not write to either the old or the next user's account. Pair again with a disposable different user and confirm no earlier data appears. Verify the same-account phone record remains intact and that app-only days omit the optional tab fields. Check GUI smoke on Mac and Windows.

## Known limits / next phases

- Chrome, Edge and Brave are **implementation targets**, not verified compatible releases until the above checks pass. Browser extension CORS/loopback permissions and OS native foreground behavior need actual runtime validation. Safari/Firefox, mobile tabs, Android/iOS capture, and store approval are not part of this phase.
- Only observed tab activations in a focused normal window are counted. No content navigation within one tab, cross-window transitions as tab switches, private windows, per-tab duration, browser identity beyond the approved family, or exact count of rapid events lost during sampling/OS delays. One paired profile per browser family; re-pair replaces the previous capability. The stale-input cutoff, bounded queue and native foreground validation intentionally prefer undercounting unknown activity to inventing switches. A hung native query can delay future tab observations until the runtime restarts. Coverage is partial; the periodic snapshot is a baseline, not a substitute for event capture.
- Dashboard display is not changed; existing combined-switch consumers see the new combined meaning and separate tab fields are available to later UI work. No cross-device overlap/deduplication or global timeline is introduced. Android native usage capture and iOS Screen Time capability/permissions, cross-device chronological aggregation and metric validation remain separate modules. Do not equate measured switching with direct neurological load.
