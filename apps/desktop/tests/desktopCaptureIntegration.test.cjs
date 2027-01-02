/**
 * Phase 5C.2 — desktop capture integration tests.
 *
 * Simulated macOS and Windows lifecycle: the real ActiveWindowTracker (with
 * injected fake platform dependencies), the Phase 5B.2B provenance recorder,
 * the Phase 5C.2 live transition window, the desktop capture adapter, the
 * runtime clock port, and the Phase 5C.1 MeasurementRuntime all run together
 * on a manual scheduler. No Electron binary, no physical hardware, no network.
 *
 * Privacy is enforced by fixture: the fake active-window result throws if its
 * window title or URL is ever accessed.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  ClockEraTracker,
  alignMonotonicInterval,
  createMeasurementRuntime,
} = require('@cognitrack/shared');
const {
  ActiveWindowTracker,
} = require('../dist-electron/electron/main/activeWindowTracker');
const {
  DesktopCaptureProvenanceRecorder,
} = require('../dist-electron/electron/main/desktopCaptureProvenance');
const {
  PollTransitionDiagnostics,
} = require('../dist-electron/electron/main/pollTransitionDiagnostics');
const {
  DesktopMeasurementCaptureAdapter,
} = require('../dist-electron/electron/main/desktopCaptureIntegration');
const {
  createRuntimeClockPort,
} = require('../dist-electron/electron/main/runtimeClockPort');
const {
  createDesktopMeasurementWiring,
  desktopScopeKey,
  desktopAccountContext,
} = require('../dist-electron/electron/main/desktopMeasurementWiring');

const BASE_MONO = 1000;
const BASE_WALL = 1735000000000;
const POLICY = { maxRoundTripMs: 200, maxAgeMs: 60000, maxDriftPpm: 1000 };
const flush = () => new Promise(resolve => setImmediate(resolve));

// ------------------------------------------------------------------ harness

class ManualScheduler {
  constructor() {
    this.mono = BASE_MONO;
    this.timers = new Map();
    this.nextId = 1;
  }
  now() { return this.mono; }
  wallNow() { return BASE_WALL + this.mono; }
  setTimeout(callback, delayMs) { return this.add(callback, delayMs, null); }
  setInterval(callback, intervalMs) { return this.add(callback, intervalMs, intervalMs); }
  clearTimeout(handle) { this.timers.delete(handle); }
  clearInterval(handle) { this.timers.delete(handle); }
  get timerCount() { return this.timers.size; }
  async advance(ms) {
    const target = this.mono + ms;
    for (;;) {
      let nextId = null;
      let nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.due <= target && entry.due < nextDue) {
          nextDue = entry.due;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId);
      this.mono = entry.due;
      if (entry.intervalMs !== null) entry.due += entry.intervalMs;
      else this.timers.delete(nextId);
      entry.callback();
      await flush();
    }
    this.mono = target;
    await flush();
  }
  add(callback, delayMs, intervalMs) {
    const id = this.nextId++;
    this.timers.set(id, { callback, due: this.mono + delayMs, intervalMs });
    return id;
  }
}

class FakePersistence {
  constructor() {
    this.commits = [];
    this.openCount = 0;
    this.closeCount = 0;
  }
  async open() { this.openCount++; return { ok: true, value: null }; }
  async commitSnapshots(context, input) {
    this.commits.push({ scopeKey: context.scopeKey, window: input.window, snapshots: input.snapshots });
    return { ok: true, value: { committedCount: input.snapshots.length } };
  }
  async close() { this.closeCount++; }
}

class FakeTransport {
  constructor(status = 'disconnected') {
    this.statusValue = status;
    this.publishes = [];
    this.publishResult = { ok: true, value: null };
  }
  status() { return this.statusValue; }
  async publish(context, snapshots) {
    this.publishes.push({ scopeKey: context.scopeKey, count: snapshots.length });
    return this.publishResult;
  }
}

function makeContext(scopeKey = 'scope-alice-0001', sessionToken = 'token-alice-0001') {
  return {
    scopeKey,
    deviceId: 'device-desktop-01',
    deviceType: 'desktop',
    platform: 'macos',
    enrollmentGeneration: 1,
    sessionToken,
    isCurrent: () => true,
  };
}

function makeEvidenceProvider(clockEraTracker, scheduler) {
  return async () => {
    const clockId = clockEraTracker.currentClockId;
    if (!clockId) return null;
    const now = scheduler.now();
    return {
      authorityId: 'test-authority',
      protocol: 'nts',
      authenticated: true,
      accuracyBoundVerified: true,
      clockId,
      sentMonoMs: now,
      receivedMonoMs: now,
      serverEpochMs: BASE_WALL + now,
      serverErrorMs: 5,
      resolutionMs: 1,
    };
  };
}

function makeWiringHarness(options = {}) {
  const scheduler = new ManualScheduler();
  const persistence = new FakePersistence();
  const transport = new FakeTransport(options.transportStatus ?? 'disconnected');
  const platform = options.platform ?? 'macos';
  const context = options.context ?? makeContext();
  let handle;
  const wiring = createDesktopMeasurementWiring({
    platform,
    accountContext: () => context,
    clockPolicy: options.policy ?? POLICY,
    persistence,
    transport,
    scheduler,
    requestEvidence: makeEvidenceProvider(
      { get currentClockId() { return handle.clockEraTracker.currentClockId; } },
      scheduler,
    ),
    ownerIsCurrent: () => true,
    hasCapturePermission: () => true,
    monotonicNow: () => scheduler.now(),
    wallNow: () => scheduler.wallNow(),
    nextClockId: (() => { let seq = 0; return () => `era-${++seq}`; })(),
    drainIntervalMs: options.drainIntervalMs ?? 1000,
    captureConfig: options.captureConfig ?? {
      pollIntervalMs: 1000,
      maxSampleGapMs: 2500,
      maxWallJumpMs: 60000,
      maxPollLatencyMs: 2000,
      idleThresholdSeconds: 60,
    },
  });
  handle = wiring;
  return { wiring, scheduler, persistence, transport, context };
}

function makeAdapterHarness(options = {}) {
  const scheduler = new ManualScheduler();
  const clockEraTracker = new ClockEraTracker();
  const context = options.context ?? makeContext();
  const adapter = new DesktopMeasurementCaptureAdapter({
    platform: options.platform ?? 'macos',
    pollIntervalMs: 1000,
    maxSampleGapMs: 2500,
    maxWallJumpMs: 60000,
    maxPollLatencyMs: 2000,
    idleThresholdSeconds: 60,
    ownerIsCurrent: options.ownerIsCurrent ?? (() => true),
    hasCapturePermission: options.hasCapturePermission ?? (() => true),
    clockEraTracker,
    nextClockId: (() => { let seq = 0; return () => `era-${++seq}`; })(),
    monotonicNow: () => scheduler.now(),
    wallNow: () => scheduler.wallNow(),
  });
  adapter.start(context);
  return { adapter, scheduler, clockEraTracker, context };
}

function poll(monoStart, options = {}) {
  const monoEnd = options.monoEnd ?? monoStart + 10;
  return {
    pollStartMonoMs: monoStart,
    pollEndMonoMs: monoEnd,
    wallMs: options.wallMs ?? BASE_WALL + monoEnd,
    idleState: options.idleState ?? 'active',
    idleSeconds: options.idleSeconds ?? 0,
    hasForegroundApp: options.hasForegroundApp ?? true,
  };
}

/** Privacy fixture: throws if title/URL are ever accessed. */
function app(name) {
  return {
    owner: { name, processId: 1, path: '/fixture' },
    id: 1,
    get title() { throw new Error('Window title must not be accessed'); },
    get url() { throw new Error('Browser URL must not be accessed'); },
  };
}

function stubStore() {
  return {
    latestEnd: 0,
    events: [],
    getLatestCaptureEnd() { return this.latestEnd; },
    insertEvent(event) { this.events.push(event); },
    insertEvents(events) { this.events.push(...events); },
  };
}

// ------------------------------------------------- A. tracker poll hook

function makeTrackerEnv(options = {}) {
  const env = {
    wall: BASE_WALL + BASE_MONO,
    mono: BASE_MONO,
    idle: 0,
    idleState: 'active',
    tick: null,
    emissions: [],
  };
  const monitor = new EventEmitter();
  monitor.getSystemIdleTime = () => env.idle;
  monitor.getSystemIdleState = () => env.idleState;
  const store = stubStore();
  const tracker = new ActiveWindowTracker(store, () => true, {
    monitor,
    readActiveWindow: async () => app(options.appName ?? 'Code'),
    setInterval: (fn) => { env.tick = fn; return 1; },
    clearInterval: () => { env.tick = null; },
    now: () => (options.wallNow ? options.wallNow() : env.wall),
    monotonicNow: () => (options.monoNow ? options.monoNow() : env.mono),
  });
  env.tracker = tracker;
  env.store = store;
  env.monitor = monitor;
  return env;
}

test('tracker emits bracketed poll observations to an attached observer', async () => {
  const env = makeTrackerEnv();
  env.tracker.setPollObserver(observation => env.emissions.push(observation));
  env.tracker.start();
  env.mono = 2000; env.wall = BASE_WALL + 2000;
  await env.tick(); // baseline poll
  assert.equal(env.emissions.length, 1);
  const observation = env.emissions[0];
  assert.equal(observation.pollStartMonoMs, 2000);
  assert.ok(observation.pollEndMonoMs >= observation.pollStartMonoMs);
  assert.equal(observation.idleState, 'active');
  assert.equal(observation.idleSeconds, 0);
  assert.equal(observation.hasForegroundApp, true);
  // Second poll produces the first scalar interval events (baseline is not a switch).
  env.mono = 3000; env.wall = BASE_WALL + 3000;
  await env.tick();
  assert.equal(env.emissions.length, 2);
  assert.ok(env.store.events.length > 0, 'scalar capture continued unchanged');
  env.tracker.stop();
});

test('tracker remains inert for the scalar pipeline when no observer is attached', async () => {
  const env = makeTrackerEnv();
  env.tracker.start();
  env.mono = 2000; env.wall = BASE_WALL + 2000;
  await env.tick();
  env.mono = 3000; env.wall = BASE_WALL + 3000;
  await env.tick();
  assert.ok(env.store.events.length > 0); // scalar path unaffected
  env.tracker.stop();
});

test('observer exceptions never break scalar capture', async () => {
  const env = makeTrackerEnv();
  env.tracker.setPollObserver(() => { throw new Error('observer failure'); });
  env.tracker.start();
  env.mono = 2000; env.wall = BASE_WALL + 2000;
  await env.tick(); // must not throw
  env.mono = 3000; env.wall = BASE_WALL + 3000;
  await env.tick();
  assert.ok(env.store.events.length > 0);
  env.tracker.stop();
});

test('locked and unknown idle states are reported honestly', async () => {
  const env = makeTrackerEnv();
  env.tracker.setPollObserver(observation => env.emissions.push(observation));
  env.tracker.start();
  env.idleState = 'locked';
  env.mono = 2000; env.wall = BASE_WALL + 2000;
  await env.tick();
  assert.equal(env.emissions[0].idleState, 'locked');
  assert.equal(env.emissions[0].idleSeconds, null);
  env.tracker.stop();
});

test('the tracker never reads window titles or URLs (privacy fixture)', async () => {
  const env = makeTrackerEnv();
  env.tracker.setPollObserver(o => env.emissions.push(o));
  env.tracker.start();
  env.mono = 2000; env.wall = BASE_WALL + 2000;
  await env.tick(); // app() throws on title/url access; a clean run proves privacy
  assert.equal(env.emissions.length, 1);
  assert.equal(env.emissions[0].hasForegroundApp, true);
  assert.deepEqual(Object.keys(env.emissions[0]).sort(), [
    'hasForegroundApp', 'idleSeconds', 'idleState', 'pollEndMonoMs', 'pollStartMonoMs', 'wallMs',
  ]);
  env.tracker.stop();
});

// ------------------------------------------- B. adapter lifecycle (macOS/Windows)

for (const platform of ['macos', 'windows']) {
  test(`${platform}: active polls produce qualified observations and sequenced batches`, async () => {
    const { adapter, context } = makeAdapterHarness({ platform });
    adapter.handleTrackerPoll(poll(1000)); // baseline
    adapter.handleTrackerPoll(poll(2000)); // qualified active [1010, 2010]
    const batch = await adapter.drainEvidence(context);
    assert.ok(batch);
    assert.equal(batch.sequence, 1);
    assert.equal(batch.accountScope, context.scopeKey);
    assert.equal(batch.sessionToken, context.sessionToken);
    assert.equal(batch.enrollmentGeneration, 1);
    assert.ok(batch.clockId);
    assert.ok(batch.windowStartMonoMs <= 1010);
    assert.ok(batch.windowEndMonoMs >= 2010);
    const kinds = batch.observations.map(o => `${o.kind}:${o.reason ?? '-'}`);
    assert.ok(kinds.some(k => k.startsWith('unknown-gap:baseline-sample')));
    assert.ok(kinds.some(k => k === 'foreground-active:-'));
    // Strict privacy envelope: exactly the 10 permitted keys, no identity fields.
    for (const observation of batch.observations) {
      assert.deepEqual(Object.keys(observation).sort(), [
        'captureLatencyMs', 'clockId', 'evidenceQuality', 'extraRoundingMs', 'kind',
        'monoEndMs', 'monoStartMs', 'reason', 'samplingUncertaintyMs', 'source',
      ]);
      assert.equal(observation.source, platform);
    }
    // Next drain is empty until new polls arrive; sequence advances.
    assert.equal(await adapter.drainEvidence(context), null);
    adapter.handleTrackerPoll(poll(3000));
    const batch2 = await adapter.drainEvidence(context);
    assert.equal(batch2.sequence, 2);
    adapter.stop('session-ended');
  });

  test(`${platform}: lock events cannot create false activity`, async () => {
    const { adapter, context } = makeAdapterHarness({ platform });
    adapter.handleTrackerPoll(poll(1000));
    adapter.handleTrackerPoll(poll(2000));
    adapter.handleLifecycle('screen-lock');
    const batch = await adapter.drainEvidence(context);
    assert.ok(batch);
    const lockObservation = batch.observations.find(o => o.reason === 'lock-screen');
    assert.ok(lockObservation, 'lock must produce an honest gap observation');
    assert.equal(lockObservation.kind, 'unknown-gap');
    assert.equal(lockObservation.evidenceQuality, 'none');
    // The lock itself must not add any foreground-active evidence.
    const activeAfterLock = batch.observations.filter(
      o => o.kind === 'foreground-active' && o.monoStartMs >= 2010,
    );
    assert.equal(activeAfterLock.length, 0);
    adapter.stop('session-ended');
  });

  test(`${platform}: sleep invalidates the era, resume recalibrates, and sleep cannot inflate active time`, async () => {
    const { adapter, clockEraTracker, context } = makeAdapterHarness({ platform });
    adapter.handleTrackerPoll(poll(1000));
    adapter.handleTrackerPoll(poll(2000));
    const eraBefore = clockEraTracker.currentClockId;
    adapter.handleLifecycle('system-sleep');
    assert.equal(clockEraTracker.active, false, 'sleep must invalidate the clock era');
    const sleepGap = (await adapter.drainEvidence(context)).observations.find(
      o => o.reason === 'suspend',
    );
    assert.ok(sleepGap, 'sleep must produce an unknown gap');
    // Resume begins a fresh era; pre-sleep ticks are never joined with post-resume ticks.
    adapter.handleLifecycle('system-resume');
    const eraAfter = clockEraTracker.currentClockId;
    assert.ok(eraAfter && eraAfter !== eraBefore, 'resume must rotate the clock era');
    adapter.handleTrackerPoll(poll(8000)); // baseline in the new era
    adapter.handleTrackerPoll(poll(9000)); // qualified in the new era only
    const batch = await adapter.drainEvidence(context);
    const activeSpans = batch.observations.filter(o => o.kind === 'foreground-active');
    assert.ok(activeSpans.length >= 1);
    for (const span of activeSpans) {
      // No span may cross the sleep interval [2010, 8000].
      assert.ok(span.monoEndMs <= 2010 || span.monoStartMs >= 8000,
        `span [${span.monoStartMs}, ${span.monoEndMs}] crosses the sleep gap`);
      assert.equal(span.clockId, eraAfter, 'post-resume evidence must belong to the new era');
    }
    adapter.stop('session-ended');
  });

  test(`${platform}: permission loss stops collection with an unavailable gap`, async () => {
    let permitted = true;
    const { adapter, context } = makeAdapterHarness({
      hasCapturePermission: () => permitted,
    });
    adapter.handleTrackerPoll(poll(1000));
    permitted = false;
    adapter.handleTrackerPoll(poll(2000));
    assert.equal(adapter.permissionState(), 'denied');
    const batch = await adapter.drainEvidence(context);
    assert.equal(batch, null, 'stopped adapter must not drain');
    assert.equal(adapter.health().state, 'not-started');
  });

  test(`${platform}: slow polling preserves uncertain gaps`, async () => {
    const { adapter, context } = makeAdapterHarness({ platform });
    adapter.handleTrackerPoll(poll(1000, { monoEnd: 1010 }));
    // A poll whose bracket latency exceeds maxPollLatencyMs (2000).
    adapter.handleTrackerPoll(poll(2000, { monoEnd: 4500 }));
    const batch = await adapter.drainEvidence(context);
    assert.ok(batch);
    const latencyGap = batch.observations.find(o => o.reason === 'poll-latency-exceeded');
    assert.ok(latencyGap, 'slow poll must be preserved as an uncertain gap');
    assert.equal(latencyGap.kind, 'unknown-gap');
    adapter.stop('session-ended');
  });

  test(`${platform}: sample gaps and unknown coverage are reported honestly`, async () => {
    const { adapter, context } = makeAdapterHarness({ platform });
    adapter.handleTrackerPoll(poll(1000));
    adapter.handleTrackerPoll(poll(2000));
    // Gap larger than maxSampleGapMs (2500).
    adapter.handleTrackerPoll(poll(6000));
    const healthBefore = adapter.health();
    const batch = await adapter.drainEvidence(context);
    assert.ok(batch);
    const sampleGap = batch.observations.find(o => o.reason === 'sample-gap');
    assert.ok(sampleGap, 'missing coverage must surface as a sample-gap observation');
    assert.ok(healthBefore.unknownCoverageMs > 0, 'gap-only polls accumulate unknown coverage');
    adapter.stop('session-ended');
  });

  test(`${platform}: stop clears buffered evidence so accounts cannot leak`, async () => {
    const contextA = makeContext('scope-alice-0001', 'token-alice-0001');
    const contextB = makeContext('scope-bob-0002', 'token-bob-0002');
    const { adapter, context } = makeAdapterHarness({ context: contextA });
    adapter.handleTrackerPoll(poll(1000));
    adapter.handleTrackerPoll(poll(2000));
    assert.notEqual(await adapter.drainEvidence(contextA), null);
    // Account retirement clears the buffer.
    adapter.stop('account-changed');
    adapter.start(contextB);
    assert.equal(await adapter.drainEvidence(contextB), null,
      'previous-account evidence must not survive account retirement');
    // Stale context can never drain the new session.
    assert.equal(await adapter.drainEvidence(contextA), null);
    adapter.stop('session-ended');
  });
}

// ------------------------------------------- C. browser evidence & transitions

test('browser notifications keep their latency uncertainty and never become activity', () => {
  const window = new PollTransitionDiagnostics();
  window.observeBrowserSignal({ kind: 'activate' }, 5000, 2500);
  window.observeBrowserSignal({ kind: 'blur' }, 6000, 1200);
  const events = window.drainEvents();
  assert.equal(events.length, 2);
  const [activation, blur] = events;
  assert.equal(activation.kind, 'browser-tab-activation');
  assert.equal(activation.source, 'browser-notification');
  assert.equal(activation.exactTimestamp, false);
  assert.equal(activation.timingUncertaintyMs, 2500);
  assert.equal(activation.monoStartMs, null, 'a delayed notification cannot establish an exact action time');
  assert.equal(activation.monoEndMs, 5000);
  assert.equal(blur.kind, 'browser-blur');
  assert.equal(blur.timingUncertaintyMs, 1200);
});

test('live transitions distinguish app switching from tab activation', () => {
  const window = new PollTransitionDiagnostics();
  const baseObservation = {
    source: 'macos',
    evidenceQuality: 'monotonic-bracketed',
    clockId: 'era-1',
    captureLatencyMs: 10,
    samplingUncertaintyMs: 1000,
    extraRoundingMs: 0,
    reason: null,
  };
  window.observePollObservations([
    { ...baseObservation, kind: 'confirmed-inactive', monoStartMs: 1000, monoEndMs: 1500 },
    { ...baseObservation, kind: 'foreground-active', monoStartMs: 1500, monoEndMs: 2500 },
  ]);
  window.observeBrowserSignal({ kind: 'activate' }, 2600, 2500);
  window.observePollObservations([
    { ...baseObservation, kind: 'unknown-gap', monoStartMs: null, monoEndMs: null, reason: 'sample-gap' },
    { ...baseObservation, kind: 'foreground-active', monoStartMs: 4000, monoEndMs: 5000 },
  ]);
  const events = window.drainEvents();
  const kinds = events.map(e => e.kind);
  assert.deepEqual(kinds, [
    'device-activity-start',
    'browser-tab-activation',
    'unknown-gap',
    'device-activity-start',
  ]);
  const start = events[0];
  assert.equal(start.source, 'poll-bracketed');
  assert.equal(start.exactTimestamp, true);
  assert.equal(start.timingUncertaintyMs, 1010, 'transition carries the observation uncertainty bound');
  assert.equal(events[1].exactTimestamp, false);
  assert.equal(events[2].monoStartMs, null);
});

test('live transition buffer is bounded and resets cleanly', () => {
  const window = new PollTransitionDiagnostics({ maxBufferedEvents: 2 });
  const observation = {
    source: 'macos',
    kind: 'unknown-gap',
    evidenceQuality: 'none',
    clockId: null,
    monoStartMs: null,
    monoEndMs: null,
    captureLatencyMs: 0,
    samplingUncertaintyMs: 0,
    extraRoundingMs: 0,
    reason: 'sample-gap',
  };
  // Establish continuity, then overflow the buffer.
  window.observePollObservations([
    { ...observation, kind: 'confirmed-inactive', evidenceQuality: 'monotonic-bracketed', monoStartMs: 0, monoEndMs: 1 },
  ]);
  for (let i = 0; i < 5; i++) window.observeBrowserSignal({ kind: 'activate' }, 100 + i, 10);
  assert.equal(window.droppedEventCount, 3);
  assert.equal(window.drainEvents().length, 2);
  window.reset();
  assert.equal(window.drainEvents().length, 0);
  assert.equal(window.droppedEventCount, 0);
});

test('adapter forwards browser signals without touching device evidence', async () => {
  const { adapter, context } = makeAdapterHarness();
  adapter.handleTrackerPoll(poll(1000));
  adapter.handleBrowserSignal({ kind: 'activate' }, 1500, 2500);
  const health = adapter.health();
  assert.equal(health.lastEvidenceMonoMs, null, 'browser signals are not device evidence');
  const events = adapter.drainTransitionEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'browser-tab-activation');
  adapter.stop('session-ended');
});

// ------------------------------------------- D. runtime clock port

test('clock port begins eras, installs anchors, aligns windows, and reports calibration', async () => {
  const scheduler = new ManualScheduler();
  const clockEraTracker = new ClockEraTracker();
  const port = createRuntimeClockPort({
    clockEraTracker,
    policy: POLICY,
    nextClockId: (() => { let seq = 0; return () => `era-${++seq}`; })(),
    requestEvidence: makeEvidenceProvider(clockEraTracker, scheduler),
  });
  port.beginEra({ scopeKey: 'scope-a', sessionToken: 'token-a', monoMs: 1000, wallMs: BASE_WALL + 1000 });
  assert.equal(port.eraSnapshot().active, true);
  const calibrated = await port.requestCalibration();
  assert.equal(calibrated.accepted, true);
  assert.ok(port.currentAnchor());
  assert.equal(port.calibrationStatus(2000).status, 'valid');
  const aligned = port.alignWindow(1500, 2500);
  assert.ok(aligned);
  assert.ok(aligned.endEpochMs > aligned.startEpochMs);
  const sample = port.observeSample({ monoMs: 2600, wallMs: BASE_WALL + 2600 });
  assert.equal(sample.ok, true);
  port.invalidateEra('suspend-resume');
  assert.equal(port.eraSnapshot().active, false);
});

test('clock port without authority evidence fails closed (never fabricates UTC)', async () => {
  const scheduler = new ManualScheduler();
  const clockEraTracker = new ClockEraTracker();
  const port = createRuntimeClockPort({
    clockEraTracker,
    policy: POLICY,
    nextClockId: () => 'era-1',
    requestEvidence: async () => null,
  });
  port.beginEra({ scopeKey: 'scope-a', sessionToken: 'token-a', monoMs: 1000, wallMs: BASE_WALL + 1000 });
  const result = await port.requestCalibration();
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'no-authority-evidence');
});

// ------------------------------------------- E. end-to-end runtime integration

test('failed desktop write retries the original batch before reading newer polls', async () => {
  const { wiring, scheduler, persistence } = makeWiringHarness();
  const commit = persistence.commitSnapshots.bind(persistence);
  const attempts = [];
  persistence.commitSnapshots = async (ctx, input) => {
    attempts.push(input);
    if (attempts.length === 1) return { ok: false, reason: 'storage-busy' };
    return commit(ctx, input);
  };
  await wiring.start();
  await flush();
  wiring.handleTrackerPoll(poll(1000));
  wiring.handleTrackerPoll(poll(2000));
  await scheduler.advance(1000);
  assert.equal(persistence.commits.length, 0);
  wiring.runtime.reportRecovery();
  wiring.handleTrackerPoll(poll(3000));
  await scheduler.advance(1000);
  assert.equal(persistence.commits.length, 1);
  assert.deepEqual(attempts[1], attempts[0]);
  await scheduler.advance(1000);
  assert.equal(persistence.commits.length, 2);
  assert.deepEqual(attempts.map(a => a.producerSequence), [1, 1, 2]);
  await wiring.stop('shutdown');
});

test('desktop evidence reaches the runtime automatically with authoritative alignment', async () => {
  const { wiring, scheduler, persistence, context } = makeWiringHarness();
  await wiring.start();
  await flush();
  assert.equal(wiring.runtime.currentState, 'running');

  wiring.handleTrackerPoll(poll(1000)); // baseline
  wiring.handleTrackerPoll(poll(2000)); // qualified active [1010, 2010]
  await scheduler.advance(1000); // drain tick

  assert.equal(persistence.commits.length, 1);
  const commit = persistence.commits[0];
  assert.equal(commit.scopeKey, context.scopeKey);
  const snapshot = commit.snapshots[0];
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.deviceType, 'desktop');
  // Expected spans equal the authoritative Phase 5B.2A alignment of the same bracket.
  const anchor = wiring.clockEraTracker.currentAnchor;
  const clockId = wiring.clockEraTracker.currentClockId;
  const expected = alignMonotonicInterval(anchor, clockId, 1010, 2010, POLICY, 20, 1000);
  assert.ok(expected);
  assert.equal(snapshot.spans.length, 1);
  assert.equal(snapshot.spans[0].startMs, expected.startEpochMs);
  assert.equal(snapshot.spans[0].endMs, expected.endEpochMs);
  assert.equal(snapshot.spans[0].state, 'active');
  assert.equal(snapshot.clockUncertaintyMs, expected.uncertaintyMs);

  const health = wiring.health();
  assert.equal(health.persistence.committedSnapshotCount, 1);
  assert.equal(health.qualification.qualifiedBatchCount, 1);
  assert.equal(health.rejectedEvidence.total, 0);
  await wiring.stop('shutdown');
});

test('the real tracker feed reaches the runtime end-to-end (no second polling loop)', async () => {
  const { wiring, scheduler, persistence, context } = makeWiringHarness();
  await wiring.start();
  await flush();
  assert.equal(wiring.runtime.currentState, 'running');

  // One monotonic clock for the whole system: the tracker, the adapter, and
  // the runtime drain all read the scheduler, exactly as production reads a
  // single performance.now() source.
  const env = makeTrackerEnv({
    monoNow: () => scheduler.now(),
    wallNow: () => scheduler.wallNow(),
  });
  wiring.attachTracker(env.tracker);
  env.tracker.start();

  await scheduler.advance(1000); // mono 2000; first drain tick (empty buffer)
  await env.tick();              // poll 1 at mono 2000: baseline
  await scheduler.advance(1000); // mono 3000; drain tick: gap-only batch (unavailable)
  await env.tick();              // poll 2 at mono 3000: qualified active [2000, 3000]
  await scheduler.advance(1000); // mono 4000; drain tick: commit

  assert.equal(persistence.commits.length, 1);
  const snapshot = persistence.commits[0].snapshots[0];
  const anchor = wiring.clockEraTracker.currentAnchor;
  const clockId = wiring.clockEraTracker.currentClockId;
  const expected = alignMonotonicInterval(anchor, clockId, 2000, 3000, POLICY, 0, 1000);
  assert.ok(expected);
  assert.equal(snapshot.spans.length, 1);
  assert.equal(snapshot.spans[0].startMs, expected.startEpochMs);
  assert.equal(snapshot.spans[0].endMs, expected.endEpochMs);
  assert.equal(snapshot.spans[0].state, 'active');
  assert.equal(persistence.commits[0].scopeKey, context.scopeKey);

  env.tracker.stop();
  await wiring.stop('shutdown');
});

test('missing polls produce unknown coverage, not activity', async () => {
  const { wiring, scheduler, persistence } = makeWiringHarness();
  await wiring.start();
  await flush();
  wiring.handleLifecycle('screen-lock'); // gap-only evidence
  await scheduler.advance(1000);
  assert.equal(persistence.commits.length, 0, 'gap evidence must never commit as activity');
  const health = wiring.health();
  assert.equal(health.qualification.unavailableBatchCount, 1);
  assert.equal(health.qualification.qualifiedBatchCount, 0);
  assert.ok(health.unknownCoverageMs > 0);
  await wiring.stop('shutdown');
});

test('sleep cannot inflate active time end-to-end across an era rotation', async () => {
  const { wiring, scheduler, persistence } = makeWiringHarness();
  await wiring.start();
  await flush();

  // Era A: one qualified span, committed.
  wiring.handleTrackerPoll(poll(1000));
  wiring.handleTrackerPoll(poll(2000));
  await scheduler.advance(1000);
  assert.equal(persistence.commits.length, 1);
  const eraASpan = persistence.commits[0].snapshots[0].spans[0];

  // Sleep then resume: fresh era + recalibration.
  wiring.handleLifecycle('system-sleep');
  assert.equal(wiring.runtime.currentState, 'suspended');
  wiring.handleLifecycle('system-resume');
  await flush();
  assert.equal(wiring.runtime.currentState, 'running');

  // Era B: new qualified span.
  wiring.handleTrackerPoll(poll(8000));
  wiring.handleTrackerPoll(poll(9000));
  await scheduler.advance(1000);

  assert.equal(persistence.commits.length, 2);
  const eraBSnapshot = persistence.commits[1].snapshots[0];
  assert.equal(eraBSnapshot.spans.length, 1);
  const eraBSpan = eraBSnapshot.spans[0];
  // No span may cross the sleep interval; era B activity is separate from era A.
  assert.ok(eraBSpan.endMs <= eraASpan.startMs || eraBSpan.startMs >= eraASpan.endMs + 1000,
    'era B span must not be contiguous with era A span');
  assert.ok(eraBSpan.startMs > eraASpan.endMs, 'era B must start after era A ended');

  await wiring.stop('shutdown');
});

test('account switch isolates buffered desktop evidence', async () => {
  const contextA = makeContext('scope-alice-0001', 'token-alice-0001');
  let current = contextA;
  const scheduler = new ManualScheduler();
  const persistence = new FakePersistence();
  const transport = new FakeTransport();
  let handle;
  const wiring = createDesktopMeasurementWiring({
    platform: 'macos',
    accountContext: () => current,
    clockPolicy: POLICY,
    persistence,
    transport,
    scheduler,
    requestEvidence: makeEvidenceProvider(
      { get currentClockId() { return handle.clockEraTracker.currentClockId; } },
      scheduler,
    ),
    ownerIsCurrent: () => true,
    hasCapturePermission: () => true,
    monotonicNow: () => scheduler.now(),
    wallNow: () => scheduler.wallNow(),
    nextClockId: (() => { let seq = 0; return () => `era-${++seq}`; })(),
    drainIntervalMs: 1000,
  });
  handle = wiring;

  await wiring.start();
  await flush();
  wiring.handleTrackerPoll(poll(1000));
  wiring.handleTrackerPoll(poll(2000)); // buffered, not yet drained

  // Switch accounts: buffered account-A evidence must not survive.
  current = makeContext('scope-bob-0002', 'token-bob-0002');
  await wiring.stop('account-switch');
  await wiring.start();
  await flush();
  assert.equal(wiring.runtime.currentState, 'running');

  wiring.handleTrackerPoll(poll(8000));
  wiring.handleTrackerPoll(poll(9000));
  await scheduler.advance(1000);

  assert.equal(persistence.commits.length, 1);
  assert.equal(persistence.commits[0].scopeKey, 'scope-bob-0002');
  await wiring.stop('shutdown');
});

test('device shutdown lifecycle stops the runtime and releases resources', async () => {
  const { wiring, persistence } = makeWiringHarness();
  await wiring.start();
  await flush();
  wiring.handleLifecycle('device-shutdown');
  await flush();
  await flush();
  assert.equal(wiring.runtime.currentState, 'disabled');
  assert.equal(persistence.closeCount, 1);
});

test('wiring scope key follows the platform storage-hash convention', () => {
  const key = desktopScopeKey('user-uid-123', 'device-456');
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, desktopScopeKey('user-uid-123', 'device-456'));
  assert.notEqual(key, desktopScopeKey('user-uid-124', 'device-456'));
  const context = desktopAccountContext({
    uid: 'user-uid-123',
    deviceId: 'device-456',
    sessionToken: 'token-1',
    platform: 'macos',
    isCurrent: () => true,
  });
  assert.equal(context.scopeKey, key);
  assert.equal(context.deviceType, 'desktop');
});

test('desktopCaptureProvenanceRecorder regression: profile invariants hold', () => {
  const macos = new DesktopCaptureProvenanceRecorder({
    platform: 'macos',
    pollIntervalMs: 1000,
    maxSampleGapMs: 2500,
    maxWallJumpMs: 60000,
    maxPollLatencyMs: 2000,
    idleThresholdSeconds: 60,
    ownerIsCurrent: () => true,
    hasCapturePermission: () => true,
    nextClockId: () => 'era-1',
    clockEraTracker: new ClockEraTracker(),
  });
  const windows = new DesktopCaptureProvenanceRecorder({
    platform: 'windows',
    pollIntervalMs: 1000,
    maxSampleGapMs: 2500,
    maxWallJumpMs: 60000,
    maxPollLatencyMs: 2000,
    idleThresholdSeconds: 60,
    ownerIsCurrent: () => true,
    hasCapturePermission: () => true,
    nextClockId: () => 'era-1',
    clockEraTracker: new ClockEraTracker(),
  });
  assert.equal(macos.clockProfile.requiresEraResetOnSuspend, true);
  assert.equal(windows.clockProfile.requiresEraResetOnSuspend, true);
  assert.equal(macos.clockProfile.pausesDuringSleep, true);
  assert.equal(windows.clockProfile.pausesDuringSleep, false);
});

test('a late poll cannot cross a lock and unlock generation', async () => {
  const { adapter, context } = makeAdapterHarness({ platform: 'macos' });
  adapter.start(context);
  const old = adapter.beginPoll();
  adapter.handleLifecycle('screen-lock');
  adapter.handleLifecycle('screen-unlock');
  adapter.handleTrackerPoll(poll(2000), old);
  adapter.handleTrackerPoll(poll(3000), adapter.beginPoll());
  const batch = await adapter.drainEvidence(context);
  assert.ok(batch);
  assert.equal(batch.observations.filter(o => o.kind === 'foreground-active').length, 0);
});
