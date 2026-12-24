const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ClockEraTracker,
  qualifyObservations,
  verifyTimeAuthorityEvidence,
} = require('@cognitrack/shared');
const {
  DesktopCaptureProvenanceRecorder,
  platformClockProfile,
} = require('../dist-electron/electron/main/desktopCaptureProvenance');

const POLICY = { maxRoundTripMs: 200, maxAgeMs: 120_000, maxDriftPpm: 1000 };
const BASE_WALL = 1735000000000;

function makeRecorder(platform = 'macos') {
  let ownerCurrent = true;
  let permission = true;
  let seq = 0;
  const tracker = new ClockEraTracker();
  const recorder = new DesktopCaptureProvenanceRecorder({
    platform,
    pollIntervalMs: 5_000,
    maxSampleGapMs: 10_000,
    maxWallJumpMs: 1_000,
    maxPollLatencyMs: 2_000,
    idleThresholdSeconds: 60,
    ownerIsCurrent: () => ownerCurrent,
    hasCapturePermission: () => permission,
    nextClockId: () => `boot-${++seq}`,
    clockEraTracker: tracker,
  });
  return {
    tracker,
    recorder,
    setOwnerCurrent: v => { ownerCurrent = v; },
    setPermission: v => { permission = v; },
  };
}

function poll(recorder, startMono, endMono, wall, idleState, idleSeconds, hasForegroundApp = true, scope = 'acct-1', token = 'sess-1', generation = recorder.beginPoll()) {
  return recorder.observePoll({
    captureGeneration: generation,
    pollStartMonoMs: startMono,
    pollEndMonoMs: endMono,
    wallMs: wall,
    idleState,
    idleSeconds,
    hasForegroundApp,
    accountScope: scope,
    sessionToken: token,
  });
}

test('platformClockProfile documents macOS sleep-pause behavior explicitly', () => {
  assert.equal(platformClockProfile('macos').pausesDuringSleep, true);
  assert.equal(platformClockProfile('macos').requiresEraResetOnSuspend, true);
  assert.equal(platformClockProfile('windows').requiresEraResetOnSuspend, true);
});

test('continuous active polls produce monotonic-bracketed observations with outward rounding and no app fields', () => {
  const { recorder } = makeRecorder('macos');
  recorder.start(1000, BASE_WALL, 'acct-1', 'sess-1');
  const first = poll(recorder, 1000.2, 1012.4, BASE_WALL + 12, 'active', 0);
  assert.equal(first[0].kind, 'unknown-gap');
  assert.equal(first[0].reason, 'baseline-sample');

  const second = poll(recorder, 6000.1, 6010.9, BASE_WALL + 5011, 'active', 0);
  assert.equal(second.length, 1);
  assert.equal(second[0].kind, 'foreground-active');
  assert.equal(second[0].evidenceQuality, 'monotonic-bracketed');
  assert.equal(second[0].monoStartMs, 1013);
  assert.equal(second[0].monoEndMs, 6011);
  assert.equal(second[0].captureLatencyMs, 24); // (1013-1000) + (6011-6000)
  assert.equal(second[0].samplingUncertaintyMs, 5000);
  assert.equal('appId' in second[0], false);
  assert.equal('title' in second[0], false);
  assert.equal('url' in second[0], false);
});

test('suspend and resume rotate clock era so pre-sleep and post-sleep ticks are never joined', () => {
  const { recorder, tracker } = makeRecorder('macos');
  recorder.start(1000, BASE_WALL, 'acct-1', 'sess-1');
  poll(recorder, 1000, 1010, BASE_WALL + 10, 'active', 0);
  const suspended = recorder.onSuspend();
  assert.equal(suspended.reason, 'suspend');
  assert.equal(tracker.active, false);

  // Even if macOS mach_absolute_time stayed paused at 1010 across 60s wall sleep:
  recorder.onResume(1010, BASE_WALL + 60_010);
  assert.equal(tracker.currentClockId, 'boot-2');
  const after = poll(recorder, 6010, 6020, BASE_WALL + 65_020, 'active', 0);
  assert.equal(after[0].reason, 'baseline-sample');
  assert.equal(after[0].clockId, 'boot-2');
});

test('idle transition adds 1s integer rounding; idle-to-active leaves post-input tail unknown', () => {
  const { recorder } = makeRecorder('windows');
  recorder.start(1000, BASE_WALL, 'acct-1', 'sess-1');
  poll(recorder, 1000, 1000, BASE_WALL, 'active', 0);
  const toIdle = poll(recorder, 6000, 6000, BASE_WALL + 5000, 'idle', 62);
  assert.equal(toIdle.length, 2);
  assert.equal(toIdle[0].kind, 'foreground-active');
  assert.equal(toIdle[0].extraRoundingMs, 1000);
  assert.equal(toIdle[0].monoEndMs, 4000);
  assert.equal(toIdle[1].kind, 'confirmed-inactive');
  assert.equal(toIdle[1].monoStartMs, 4000);
  assert.equal(toIdle[1].monoEndMs, 6000);
  assert.equal(toIdle[1].extraRoundingMs, 1000);

  const backActive = poll(recorder, 11000, 11000, BASE_WALL + 10000, 'active', 3);
  assert.equal(backActive.length, 2);
  assert.equal(backActive[0].kind, 'confirmed-inactive');
  assert.equal(backActive[0].monoEndMs, 8000);
  assert.equal(backActive[1].kind, 'unknown-gap');
  assert.equal(backActive[1].reason, 'idle-to-active-unattributed');
});

test('permission loss, lock, slow poll, sample gap, wall jump, shutdown, and account retirement fail closed', () => {
  const { recorder, tracker, setOwnerCurrent, setPermission } = makeRecorder('macos');
  recorder.start(1000, BASE_WALL, 'acct-1', 'sess-1');
  poll(recorder, 1000, 1000, BASE_WALL, 'active', 0);

  assert.equal(recorder.onLock().reason, 'lock-screen');
  assert.equal(poll(recorder, 6000, 6000, BASE_WALL + 5000, 'active', 0)[0].reason, 'locked');
  recorder.onUnlock();
  assert.equal(poll(recorder, 11000, 11000, BASE_WALL + 10000, 'active', 0)[0].reason, 'baseline-sample');
  assert.equal(poll(recorder, 16000, 18500, BASE_WALL + 17500, 'active', 0)[0].reason, 'poll-latency-exceeded');
  assert.equal(poll(recorder, 21000, 21000, BASE_WALL + 20000, 'active', 0)[0].reason, 'baseline-sample');
  assert.equal(poll(recorder, 35000, 35000, BASE_WALL + 34000, 'active', 0)[0].reason, 'sample-gap');

  setPermission(false);
  assert.equal(poll(recorder, 40000, 40000, BASE_WALL + 39000, 'active', 0)[0].reason, 'permission-lost');
  setPermission(true);

  assert.equal(poll(recorder, 45000, 45000, BASE_WALL + 55000, 'active', 0)[0].reason, 'clock-discontinuity');
  assert.equal(tracker.active, false);

  recorder.start(50000, BASE_WALL + 60000, 'acct-1', 'sess-2');
  setOwnerCurrent(false);
  assert.equal(poll(recorder, 55000, 55000, BASE_WALL + 65000, 'active', 0, true, 'acct-1', 'sess-2')[0].reason, 'account-retired');
  assert.equal(recorder.isRunning, false);

  setOwnerCurrent(true);
  recorder.start(60000, BASE_WALL + 70000, 'acct-1', 'sess-3');
  assert.equal(recorder.onShutdown().reason, 'device-restart');
  assert.equal(tracker.active, false);
});

test('desktop provenance observations feed cleanly into qualifyObservations end-to-end', () => {
  const { recorder, tracker } = makeRecorder('macos');
  recorder.start(1000, BASE_WALL, 'acct-1', 'sess-1');
  const anchorRes = tracker.installAnchor(
    {
      authorityId: 'nts-eu',
      protocol: 'nts',
      authenticated: true,
      accuracyBoundVerified: true,
      clockId: 'boot-1',
      sentMonoMs: 1000,
      receivedMonoMs: 1050,
      serverEpochMs: BASE_WALL,
      serverErrorMs: 5,
      resolutionMs: 1,
    },
    POLICY,
  );
  assert.equal(anchorRes.accepted, true);
  const obs = [
    ...poll(recorder, 1100, 1110, BASE_WALL + 110, 'active', 0),
    ...poll(recorder, 6100, 6110, BASE_WALL + 5110, 'active', 0),
  ];
  const qualified = qualifyObservations({
    device: { deviceId: 'desktop-mac-1', deviceType: 'desktop' },
    window: { startMs: 1734998400000, endMs: 1735084800000 },
    revision: 1,
    observations: obs,
    anchor: anchorRes.verified,
    policy: POLICY,
  });
  assert.equal(qualified.status, 'qualified');
  assert.equal(qualified.snapshot.spans.length, 1);
  assert.equal(qualified.diagnostics.unknownObservationCount, 1); // baseline gap preserved
});

test('contradictory idle readings cannot emit active spans', () => {
  const {recorder}=makeRecorder();
  recorder.start(1000,BASE_WALL,'acct-1','sess-1');
  poll(recorder,1000,1000,BASE_WALL,'active',70);
  const rows=poll(recorder,6000,6000,BASE_WALL+5000,'active',75);
  assert.ok(rows.every(o=>o.kind==='unknown-gap'));
});
test('in-flight poll from before resume cannot seed the new era',()=>{
  const {recorder}=makeRecorder();
  recorder.start(1000,BASE_WALL,'acct-1','sess-1');
  const oldGeneration = recorder.beginPoll();
  recorder.onSuspend();
  recorder.onResume(2000,BASE_WALL+10000);
  poll(recorder,1500,2100,BASE_WALL+10100,'active',0,true,'acct-1','sess-1',oldGeneration);
  assert.equal(poll(recorder,7100,7100,BASE_WALL+15100,'active',0)[0].reason,'baseline-sample');
});
test('sampling uncertainty covers a whole delayed polling interval',()=>{
  const {recorder}=makeRecorder();
  recorder.start(1000,BASE_WALL,'acct-1','sess-1');
  poll(recorder,1000,1000,BASE_WALL,'active',0);
  const rows=poll(recorder,10000,10000,BASE_WALL+9000,'active',0);
  assert.ok(rows.every(o=>o.kind==='unknown-gap'||o.samplingUncertaintyMs>=9000));
});
