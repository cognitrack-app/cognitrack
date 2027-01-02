/**
 * Phase 5C.1 — measurement runtime lifecycle tests.
 *
 * Fully deterministic: a manual scheduler replaces all timers, every port is
 * a replaceable test adapter, and clock alignment reuses the authoritative
 * Phase 5B.2A algorithms through ClockEraTracker. No real time, no hardware,
 * no network.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  MeasurementRuntime,
  createMeasurementRuntime,
  RUNTIME_STATES,
  RUNTIME_EVENT_TYPES,
  RUNTIME_TRANSITIONS,
  DEGRADE_REASONS,
  SUSPEND_REASONS,
  STOP_REASONS,
  STATE_REASONS,
  STABLE_STATES,
  transitionRuntimeState,
  stateReasonFor,
  type MeasurementRuntimeDependencies,
  type MeasurementAccountContext,
  type CapturePort,
  type CapturePermissionState,
  type CaptureHealthState,
  type CaptureHealthReport,
  type ClockPort,
  type PersistencePort,
  type TransportPort,
  type SchedulerPort,
  type SchedulerHandle,
  type PortResult,
  type TransportStatus,
  type CapturedEvidenceBatch,
  REJECTION_REASONS,
  CAPTURE_PERMISSION_STATES,
  CAPTURE_HEALTH_STATES,
  CAPTURE_LIFECYCLE_EVENTS,
  BATCH_ENVELOPE_FIELDS,
  PORT_NAMES,
  PORT_OPERATIONS,
  HEALTH_TOP_LEVEL_FIELDS,
  HEALTH_SECTION_FIELDS,
  CALIBRATION_HEALTH_STATES,
  SYNC_STATUS_STATES,
  RECOVERY_STATUS_STATES,
  ClockEraTracker,
  alignMonotonicInterval,
  type ClockPolicy,
  type RuntimeState,
  type RuntimeEvent,
  type ActivitySnapshot,
} from '../src';

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/measurement-runtime-v1.json'), 'utf8'),
);
const clockFixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/clock-provenance-v1.json'), 'utf8'),
);
const POLICY = clockFixture.policy as ClockPolicy;
const BASE_MONO = 1_000;
const BASE_WALL = 1_735_000_000_000;

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Closure-safe deferred gate (avoids TS closure narrowing on let-bound resolvers). */
class Gate {
  release: (() => void) | null = null;

  wait(): Promise<void> {
    return new Promise<void>(resolve => {
      this.release = resolve;
    });
  }

  open(): void {
    this.release?.();
  }
}

// ------------------------------------------------------------------ harness

interface TimerEntry {
  callback: () => void;
  due: number;
  intervalMs: number | null;
}

class ManualScheduler implements SchedulerPort {
  private mono = BASE_MONO;
  private timers = new Map<number, TimerEntry>();
  private nextId = 1;

  now(): number {
    return this.mono;
  }

  wallNow(): number {
    return BASE_WALL + this.mono;
  }

  setTimeout(callback: () => void, delayMs: number): SchedulerHandle {
    return this.add(callback, delayMs, null);
  }

  setInterval(callback: () => void, intervalMs: number): SchedulerHandle {
    return this.add(callback, intervalMs, intervalMs);
  }

  clearTimeout(handle: SchedulerHandle): void {
    this.timers.delete(handle as number);
  }

  clearInterval(handle: SchedulerHandle): void {
    this.timers.delete(handle as number);
  }

  get timerCount(): number {
    return this.timers.size;
  }

  /** Run every timer due within `ms`, draining microtasks between callbacks. */
  async advance(ms: number): Promise<void> {
    const target = this.mono + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.due <= target && entry.due < nextDue) {
          nextDue = entry.due;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId)!;
      this.mono = entry.due;
      if (entry.intervalMs !== null) entry.due += entry.intervalMs;
      else this.timers.delete(nextId);
      entry.callback();
      await flush();
    }
    this.mono = target;
    await flush();
  }

  private add(callback: () => void, delayMs: number, intervalMs: number | null): number {
    const id = this.nextId++;
    this.timers.set(id, { callback, due: this.mono + delayMs, intervalMs });
    return id;
  }
}

class TestAccountContext implements MeasurementAccountContext {
  private revoked = false;

  constructor(
    readonly scopeKey: string,
    readonly deviceId: string,
    readonly sessionToken: string,
    readonly enrollmentGeneration = 1,
    readonly deviceType: 'phone' | 'desktop' = 'desktop',
    readonly platform: 'macos' | 'windows' | 'android' | 'ios' = 'macos',
  ) {}

  isCurrent(): boolean {
    return !this.revoked;
  }

  revoke(): void {
    this.revoked = true;
  }
}

class FakeCapture implements CapturePort {
  readonly deviceType = 'desktop' as const;
  readonly platform = 'macos' as const;
  permission: CapturePermissionState = 'granted';
  started = false;
  startCount = 0;
  stopCount = 0;
  readonly stopReasons: string[] = [];
  readonly queue: CapturedEvidenceBatch[] = [];
  healthState: CaptureHealthState = 'healthy';
  unknownCoverageMs = 0;
  lastEvidenceMonoMs: number | null = null;
  drainHook: (() => Promise<void>) | null = null;
  readonly ackedSequences: number[] = [];
  ackShouldThrow = false;

  permissionState(): CapturePermissionState {
    return this.permission;
  }

  start(): void {
    this.started = true;
    this.startCount++;
  }

  stop(reason: string): void {
    this.started = false;
    this.stopCount++;
    this.stopReasons.push(reason);
  }

  async drainEvidence(): Promise<CapturedEvidenceBatch | null> {
    if (this.drainHook) await this.drainHook();
    return this.queue.shift() ?? null;
  }

  health(): CaptureHealthReport {
    return {
      state: this.started ? this.healthState : 'not-started',
      unknownCoverageMs: this.unknownCoverageMs,
      lastEvidenceMonoMs: this.lastEvidenceMonoMs,
    };
  }

  acknowledgeEvidence(_context: MeasurementAccountContext, sequence: number): void {
    if (this.ackShouldThrow) throw new Error('ack unavailable');
    this.ackedSequences.push(sequence);
  }
}

/**
 * Clock adapter wrapping the authoritative Phase 5B.2A ClockEraTracker.
 * Calibration synthesizes fresh authority evidence at the current monotonic
 * time (like a real authority round trip), so anchors are always valid within
 * the active era — including after suspend/resume era rotation.
 */
class FakeClock implements ClockPort {
  private eras = 0;
  private readonly tracker = new ClockEraTracker();
  anchorAvailable = true;
  calibrationShouldFail = false;
  /** Fail every requestCalibration call after this many successes (null = never). */
  failAfterCalls: number | null = null;
  requestCalibrationCalls = 0;
  readonly invalidatedEras: string[] = [];

  constructor(
    private readonly policy: ClockPolicy,
    private readonly nowFn: () => number,
  ) {}

  eraSnapshot() {
    return this.tracker.snapshot();
  }

  currentAnchor() {
    return this.tracker.currentAnchor;
  }

  beginEra(params: { scopeKey: string; sessionToken: string; monoMs: number; wallMs: number }): void {
    this.tracker.beginEra(this.eras++ === 0 ? 'boot-A' : 'boot-' + this.eras, params.monoMs, params.wallMs, params.scopeKey, params.sessionToken);
  }

  installAnchor(evidence: unknown) {
    return this.tracker.installAnchor(evidence, this.policy);
  }

  calibrationStatus(atMonoMs: number) {
    return this.tracker.calibrationStatus(atMonoMs, this.policy);
  }

  observeSample(params: { monoMs: number; wallMs: number }) {
    const clockId = this.tracker.currentClockId;
    if (!clockId) return { ok: false as const, reason: 'session-ended' as const };
    return this.tracker.observeSample(params.monoMs, params.wallMs, 60_000, '', clockId);
  }

  alignWindow(monoStartMs: number, monoEndMs: number) {
    if (!this.tracker.currentClockId) return null;
    const aligned = this.tracker.alignInterval(monoStartMs, monoEndMs, this.policy, 0, 0);
    if (!aligned) return null;
    return {
      startEpochMs: aligned.startEpochMs,
      endEpochMs: aligned.endEpochMs,
      uncertaintyMs: aligned.uncertaintyMs,
    };
  }

  async requestCalibration() {
    this.requestCalibrationCalls++;
    const shouldFail =
      this.calibrationShouldFail ||
      (this.failAfterCalls !== null && this.requestCalibrationCalls > this.failAfterCalls);
    if (shouldFail || !this.anchorAvailable) {
      return { accepted: false as const, reason: 'authority-unreachable' };
    }
    const clockId = this.tracker.currentClockId;
    if (!clockId) return { accepted: false as const, reason: 'era-inactive' };
    const now = this.nowFn();
    const evidence = {
      authorityId: 'nts-pool-eu',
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
    return this.tracker.installAnchor(evidence, this.policy);
  }

  invalidateEra(reason: string): void {
    this.invalidatedEras.push(reason);
    this.tracker.invalidate(reason as never);
  }
}

class FakePersistence implements PersistencePort {
  openResult: PortResult<null> = { ok: true, value: null };
  commitResult: PortResult<{ committedCount: number }> | Error = {
    ok: true,
    value: { committedCount: 1 },
  };
  openHook: (() => Promise<void>) | null = null;
  readonly commits: Array<{
    scopeKey: string;
    window: { startMs: number; endMs: number };
    snapshots: ActivitySnapshot[];
  }> = [];
  openCount = 0;
  closeCount = 0;

  async open(): Promise<PortResult<null>> {
    this.openCount++;
    if (this.openHook) await this.openHook();
    return this.openResult;
  }

  async commitSnapshots(
    context: MeasurementAccountContext,
    input: { window: { startMs: number; endMs: number }; snapshots: ActivitySnapshot[] },
  ): Promise<PortResult<{ committedCount: number }>> {
    if (this.commitResult instanceof Error) throw this.commitResult;
    if (!this.commitResult.ok) return this.commitResult;
    this.commits.push({
      scopeKey: context.scopeKey,
      window: input.window,
      snapshots: input.snapshots,
    });
    return this.commitResult;
  }

  async close(): Promise<void> {
    this.closeCount++;
  }
}

class FakeTransport implements TransportPort {
  publishHook?: () => Promise<void>;
  statusValue: TransportStatus = 'disconnected';
  publishResult: PortResult<null> & { retryable?: boolean } = { ok: true, value: null };
  readonly publishes: Array<{ scopeKey: string; count: number }> = [];

  status(): TransportStatus {
    return this.statusValue;
  }

  async publish(
    context: MeasurementAccountContext,
    snapshots: ActivitySnapshot[],
  ): Promise<PortResult<null> & { retryable?: boolean }> {
    this.publishes.push({ scopeKey: context.scopeKey, count: snapshots.length });
    if (this.publishHook) await this.publishHook();
    return this.publishResult;
  }
}

interface Harness {
  runtime: MeasurementRuntime;
  scheduler: ManualScheduler;
  capture: FakeCapture;
  clock: FakeClock;
  persistence: FakePersistence;
  transport: FakeTransport;
  account: TestAccountContext | null;
  stateChanges: Array<{ state: RuntimeState; reason: string | null }>;
  logs: string[];
  setAccount(next: TestAccountContext | null): void;
}

function makeHarness(options?: {
  account?: TestAccountContext | null;
  permission?: CapturePermissionState;
  transport?: TransportStatus;
  policy?: ClockPolicy;
}): Harness {
  const scheduler = new ManualScheduler();
  const capture = new FakeCapture();
  if (options?.permission) capture.permission = options.permission;
  const policy = options?.policy ?? POLICY;
  const clock = new FakeClock(policy, () => scheduler.now());
  const persistence = new FakePersistence();
  const transport = new FakeTransport();
  if (options?.transport) transport.statusValue = options.transport;
  let current: TestAccountContext | null =
    options?.account === undefined
      ? new TestAccountContext('scope-alice-0001', 'device-desktop-01', 'token-alice-0001')
      : options.account;
  const stateChanges: Array<{ state: RuntimeState; reason: string | null }> = [];
  const logs: string[] = [];
  const deps: MeasurementRuntimeDependencies = {
    capture,
    clock,
    persistence,
    transport,
    scheduler,
    currentAccount: () => current,
    onStateChange: (state, reason) => stateChanges.push({ state, reason }),
    log: message => logs.push(message),
  };
  const runtime = createMeasurementRuntime(deps, { clockPolicy: policy });
  return {
    runtime,
    scheduler,
    capture,
    clock,
    persistence,
    transport,
    get account() {
      return current;
    },
    stateChanges,
    logs,
    setAccount(next: TestAccountContext | null) {
      current = next;
    },
  };
}

async function startToRunning(h: Harness): Promise<void> {
  await h.runtime.start();
  await flush();
}

function makeObservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: 'macos',
    kind: 'foreground-active',
    evidenceQuality: 'monotonic-bracketed',
    clockId: 'boot-A',
    monoStartMs: 1_500,
    monoEndMs: 2_500,
    captureLatencyMs: 0,
    samplingUncertaintyMs: 0,
    extraRoundingMs: 0,
    reason: null,
    ...overrides,
  };
}

function makeBatch(h: Harness, overrides: Partial<CapturedEvidenceBatch> = {}): CapturedEvidenceBatch {
  const account = h.account;
  return {
    accountScope: account?.scopeKey ?? 'scope-alice-0001',
    sessionToken: account?.sessionToken ?? 'token-alice-0001',
    enrollmentGeneration: account?.enrollmentGeneration ?? 1,
    sequence: 1,
    clockId: 'boot-A',
    windowStartMonoMs: 1_500,
    windowEndMonoMs: 2_500,
    capturedAtMonoMs: 2_500,
    observations: [makeObservation()],
    ...overrides,
  };
}

// ------------------------------------------------------- A. contract fixture

describe('measurement runtime contract fixture (Phase 5C.1)', () => {
  test('states match the fixture exactly', () => {
    expect([...RUNTIME_STATES]).toEqual(fixture.states);
  });

  test('event types match the fixture exactly', () => {
    expect([...RUNTIME_EVENT_TYPES]).toEqual(fixture.events);
  });

  test('transition table matches the fixture exactly', () => {
    const keyOf = (from: string, event: string, to: string) => `${from}|${event}|${to}`;
    const actual = RUNTIME_TRANSITIONS.map(t => keyOf(t.from, t.event, t.to)).sort();
    const expected = (fixture.transitions as Array<{ from: string; event: string; to: string }>)
      .map(t => keyOf(t.from, t.event, t.to))
      .sort();
    expect(actual).toEqual(expected);
    expect(RUNTIME_TRANSITIONS.length).toEqual((fixture.transitions as unknown[]).length);
  });

  test('every fixture transition is legal in the resolver', () => {
    for (const t of fixture.transitions as Array<Record<string, string>>) {
      const event: RuntimeEvent = {
        type: t.event as RuntimeEvent['type'],
        reason:
          t.event === 'degrade'
            ? 'network-unavailable'
            : t.event === 'suspend'
              ? 'device-sleep'
              : t.event === 'stop'
                ? 'shutdown'
                : undefined,
      };
      const outcome = transitionRuntimeState(t.from as RuntimeState, event, 'running');
      expect(outcome.allowed).toBe(true);
      expect(outcome.next).toBe(t.to === 'previous-stable' ? 'running' : t.to);
    }
  });

  test('reason vocabularies match the fixture', () => {
    expect([...DEGRADE_REASONS]).toEqual(fixture.degradeReasons);
    expect([...SUSPEND_REASONS]).toEqual(fixture.suspendReasons);
    expect([...STOP_REASONS]).toEqual(fixture.stopReasons);
    expect([...STATE_REASONS]).toEqual(fixture.stateReasons);
    expect([...STABLE_STATES]).toEqual(fixture.stableStates);
  });

  test('capture, calibration, sync, and recovery vocabularies match', () => {
    expect([...CAPTURE_PERMISSION_STATES]).toEqual(fixture.capturePermissionStates);
    expect([...CAPTURE_HEALTH_STATES]).toEqual(fixture.captureHealthStates);
    expect([...CAPTURE_LIFECYCLE_EVENTS]).toEqual(fixture.lifecycleEvents);
    expect([...CALIBRATION_HEALTH_STATES]).toEqual(fixture.calibrationStates);
    expect([...SYNC_STATUS_STATES]).toEqual(fixture.syncStatuses);
    expect([...RECOVERY_STATUS_STATES]).toEqual(fixture.recoveryStatuses);
  });

  test('ports and port operations match the fixture', () => {
    expect([...PORT_NAMES]).toEqual(fixture.ports);
    for (const port of fixture.ports as string[]) {
      expect(PORT_OPERATIONS[port]).toEqual((fixture.portOperations as Record<string, string[]>)[port]);
    }
  });

  test('batch envelope and rejection vocabulary match the fixture', () => {
    expect([...BATCH_ENVELOPE_FIELDS]).toEqual(fixture.batchEnvelopeFields);
    expect([...REJECTION_REASONS]).toEqual(fixture.rejectionReasons);
  });

  test('health contract fields match the fixture', () => {
    expect([...HEALTH_TOP_LEVEL_FIELDS].sort()).toEqual(
      [...(fixture.healthContract.topLevel as string[])].sort(),
    );
    for (const section of Object.keys(fixture.healthContract) as string[]) {
      if (section === 'topLevel') continue;
      expect(HEALTH_SECTION_FIELDS[section]).toEqual(fixture.healthContract[section]);
    }
  });
});

// -------------------------------------------------------- B. state machine

describe('runtime state machine purity', () => {
  test('unlisted (state, event) pairs are rejected', () => {
    const legal = new Set(RUNTIME_TRANSITIONS.map(t => `${t.from}|${t.event}`));
    for (const from of RUNTIME_STATES) {
      for (const type of RUNTIME_EVENT_TYPES) {
        if (legal.has(`${from}|${type}`)) continue;
        const reason =
          type === 'degrade' ? 'network-unavailable' : type === 'stop' ? 'shutdown' : undefined;
        const outcome = transitionRuntimeState(from, { type, reason }, null);
        expect(outcome.allowed).toBe(false);
        expect(outcome.next).toBeNull();
      }
    }
  });

  test('degrade/suspend/stop require a vocabulary reason', () => {
    expect(transitionRuntimeState('running', { type: 'degrade' }, null).allowed).toBe(false);
    expect(transitionRuntimeState('running', { type: 'degrade', reason: 'nonsense' }, null).allowed).toBe(false);
    expect(transitionRuntimeState('running', { type: 'stop' }, null).allowed).toBe(false);
    expect(transitionRuntimeState('running', { type: 'suspend', reason: 'device-sleep' }, null).allowed).toBe(true);
  });

  test('previous-stable resolves to the recorded stable state, failing closed to calibrating', () => {
    expect(transitionRuntimeState('degraded', { type: 'recovered' }, 'running').next).toBe('running');
    expect(
      transitionRuntimeState('degraded', { type: 'recovered' }, 'waiting-for-permission').next,
    ).toBe('waiting-for-permission');
    expect(transitionRuntimeState('degraded', { type: 'recovered' }, null).next).toBe('calibrating');
    expect(transitionRuntimeState('degraded', { type: 'recovered' }, 'disabled' as RuntimeState).next).toBe(
      'calibrating',
    );
  });

  test('stop is legal from every state (account retirement and shutdown everywhere)', () => {
    for (const from of RUNTIME_STATES) {
      const outcome = transitionRuntimeState(from, { type: 'stop', reason: 'shutdown' }, null);
      expect(outcome.allowed).toBe(true);
      expect(outcome.next).toBe(
        from === 'disabled' ? 'disabled' : from === 'stopping' ? 'stopping' : 'stopping',
      );
    }
  });

  test('stateReasonFor maps events to contract reason tokens', () => {
    expect(stateReasonFor('running', { type: 'clock-ready' })).toBe('running');
    expect(stateReasonFor('degraded', { type: 'clock-unavailable' })).toBe('degraded-clock-unavailable');
    expect(stateReasonFor('suspended', { type: 'suspend', reason: 'device-sleep' })).toBe(
      'suspended-device-sleep',
    );
    expect(stateReasonFor('disabled', { type: 'stopped' })).toBe('disabled');
    expect(stateReasonFor('stopping', { type: 'stop', reason: 'account-switch' })).toBe('stop-account-switch');
    for (const reason of STATE_REASONS) {
      expect((fixture.stateReasons as string[]).includes(reason)).toBe(true);
    }
  });
});

// ------------------------------------------------- C. lifecycle acceptance

describe('runtime lifecycle acceptance criteria', () => {
  test('starting twice creates one runtime and one initialization', async () => {
    const h = makeHarness();
    const first = h.runtime.start();
    const second = h.runtime.start();
    await Promise.all([first, second]);
    await flush();
    // Granted permission auto-advances through waiting/calibrating to running.
    expect(h.persistence.openCount).toBe(1);
    expect(h.runtime.currentState).toBe('running');
    expect(h.capture.startCount).toBe(1);
    await h.runtime.start(); // ignored while running
    expect(h.persistence.openCount).toBe(1);
    expect(h.runtime.currentState).toBe('running');
    expect(h.scheduler.timerCount).toBe(1); // exactly one drain interval
  });

  test('start without a verified account fails closed with no background work', async () => {
    const h = makeHarness({ account: null });
    await h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('disabled');
    expect(h.runtime.currentStateReason).toBe('init-no-account');
    expect(h.persistence.openCount).toBe(0);
    expect(h.scheduler.timerCount).toBe(0);
    expect(h.capture.startCount).toBe(0);
  });

  test('failed initialization leaves no background work running', async () => {
    const h = makeHarness();
    h.persistence.openResult = { ok: false, reason: 'storage-unavailable' };
    await h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('disabled');
    expect(h.runtime.currentStateReason).toBe('init-storage-failed');
    expect(h.scheduler.timerCount).toBe(0);
    expect(h.capture.startCount).toBe(0);
    expect(h.clock.requestCalibrationCalls).toBe(0);
  });

  test('stopping twice is safe and closes storage once', async () => {
    const h = makeHarness();
    await startToRunning(h);
    await h.runtime.stop('shutdown');
    await h.runtime.stop('shutdown');
    expect(h.runtime.currentState).toBe('disabled');
    expect(h.persistence.closeCount).toBe(1);
    const h2 = makeHarness();
    await startToRunning(h2);
    await Promise.all([h2.runtime.stop('shutdown'), h2.runtime.stop('shutdown')]);
    expect(h2.persistence.closeCount).toBe(1);
    expect(h2.runtime.currentState).toBe('disabled');
  });

  test('logout invalidates outstanding callbacks', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const gate = new Gate();
    h.capture.drainHook = () => gate.wait();
    h.capture.queue.push(makeBatch(h));
    await h.scheduler.advance(5_000); // drain starts and hangs mid-flight
    await h.runtime.logout();
    expect(h.runtime.currentState).toBe('disabled');
    gate.open();
    await flush();
    expect(h.persistence.commits.length).toBe(0);
    expect(h.runtime.getHealth().recovery.staleCallbacksDropped).toBeGreaterThan(0);
    expect(h.capture.stopReasons).toContain('stop-logout');
    expect(h.clock.invalidatedEras).toContain('account-changed');
  });

  test('account switching cannot expose previous account evidence', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.queue.push(makeBatch(h, { sequence: 1 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(1);
    expect(h.persistence.commits[0]!.scopeKey).toBe('scope-alice-0001');

    const accountB = new TestAccountContext('scope-bob-0002', 'device-desktop-01', 'token-bob-0002');
    h.setAccount(accountB);
    await h.runtime.switchAccount();
    await flush();
    expect(h.runtime.currentState).toBe('running');
    expect(h.capture.stopReasons).toContain('stop-account-switch');
    expect(h.clock.invalidatedEras).toContain('account-changed');

    // A stale batch from account A must be rejected under account B.
    const staleA = makeBatch(h, { sequence: 1 });
    staleA.accountScope = 'scope-alice-0001';
    staleA.sessionToken = 'token-alice-0001';
    h.capture.queue.push(staleA);
    await h.scheduler.advance(5_000);
    const health = h.runtime.getHealth();
    expect((health.rejectedEvidence.byReason['account-mismatch'] ?? 0)).toBeGreaterThan(0);
    // Only the pre-switch commit exists under account A; nothing new leaks.
    expect(h.persistence.commits.filter(c => c.scopeKey === 'scope-alice-0001').length).toBe(1);
    expect(health.account.active).toBe(true);
    expect(health.account.enrollmentGeneration).toBe(1);
  });

  test('permission denied waits, then grant proceeds to running', async () => {
    const h = makeHarness({ permission: 'denied' });
    await h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('waiting-for-permission');
    expect(h.runtime.getHealth().capture.permission).toBe('denied');
    expect(h.capture.startCount).toBe(0);
    h.capture.permission = 'granted';
    h.runtime.notifyPermissionChanged();
    await flush();
    expect(h.runtime.currentState).toBe('running');
    expect(h.capture.startCount).toBe(1);
  });

  test('failed capture startup cannot report running', async () => {
    const h = makeHarness();
    h.capture.start = () => { throw new Error('capture unavailable'); };
    await h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('waiting-for-permission');
    expect(h.clock.requestCalibrationCalls).toBe(0);
    expect(h.scheduler.timerCount).toBe(0);
  });

  test('revocation fences a pending read even after permission returns', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const gate = new Gate();
    h.capture.drainHook = () => gate.wait();
    h.capture.queue.push(makeBatch(h));
    await h.scheduler.advance(5_000);
    h.runtime.notifyLifecycle('permission-lost');
    h.runtime.notifyPermissionChanged();
    await flush();
    gate.open();
    await flush();
    expect(h.runtime.currentState).toBe('running');
    expect(h.persistence.commits).toHaveLength(0);
    expect(h.capture.ackedSequences).toEqual([]);
  });

  test('permission loss while asleep prevents resume from restarting capture', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.runtime.notifyLifecycle('system-sleep');
    h.runtime.notifyLifecycle('permission-lost');
    h.runtime.notifyLifecycle('system-resume');
    await flush();
    expect(h.runtime.currentState).toBe('waiting-for-permission');
    expect(h.capture.started).toBe(false);
    h.runtime.notifyPermissionChanged();
    await flush();
    expect(h.runtime.currentState).toBe('running');
    expect(h.clock.eraSnapshot().active).toBe(true);
  });

  test('permission loss during running stops capture and waits', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.runtime.notifyLifecycle('permission-lost');
    expect(h.runtime.currentState).toBe('waiting-for-permission');
    expect(h.capture.stopReasons).toContain('permission-lost');
    expect(h.scheduler.timerCount).toBe(0);
  });

  test('sleep suspends and invalidates the clock era; resume recalibrates', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const startedBefore = h.clock.eraSnapshot().startedMonoMs!;
    await h.scheduler.advance(10_000); // move monotonic time forward before resume
    h.runtime.notifyLifecycle('system-sleep');
    expect(h.runtime.currentState).toBe('suspended');
    expect(h.runtime.currentStateReason).toBe('suspended-device-sleep');
    expect(h.clock.eraSnapshot().active).toBe(false);
    expect(h.clock.invalidatedEras).toContain('suspend-resume');
    expect(h.scheduler.timerCount).toBe(0);
    h.runtime.notifyLifecycle('system-resume');
    await flush();
    expect(h.runtime.currentState).toBe('running');
    expect(h.clock.eraSnapshot().active).toBe(true);
    expect(h.clock.eraSnapshot().startedMonoMs!).toBeGreaterThan(startedBefore);
    expect(h.clock.requestCalibrationCalls).toBeGreaterThanOrEqual(2);
  });

  test('expired calibration suspends synchronized reporting', async () => {
    // Short maxAge so expiry lands within a few drain ticks; background
    // recalibration fails so the anchor genuinely expires.
    const h = makeHarness({
      policy: { maxRoundTripMs: 200, maxAgeMs: 10_000, maxDriftPpm: 1_000 },
    });
    h.clock.failAfterCalls = 1;
    await startToRunning(h);
    await h.scheduler.advance(16_000);
    expect(h.runtime.currentState).toBe('suspended');
    expect(h.runtime.currentStateReason).toBe('suspended-clock-invalidated');
  });

  test('unavailable calibration degrades safely and recovers through sleep/resume', async () => {
    const h = makeHarness();
    h.clock.calibrationShouldFail = true;
    await h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('degraded');
    expect(h.runtime.currentStateReason).toBe('degraded-clock-unavailable');
    expect(h.capture.startCount).toBe(1); // capture continues as a safe operation
    h.runtime.notifyLifecycle('system-sleep');
    expect(h.runtime.currentState).toBe('suspended');
    h.clock.calibrationShouldFail = false;
    h.runtime.notifyLifecycle('system-resume');
    await flush();
    expect(h.runtime.currentState).toBe('running');
  });

  test('network loss degrades, retains pending work, and recovers on reconnect', async () => {
    const h = makeHarness({ transport: 'connected' });
    await startToRunning(h);
    h.capture.queue.push(makeBatch(h, { sequence: 1 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(1);
    expect(h.runtime.getHealth().sync.pendingCount).toBe(0); // flushed while connected
    expect(h.transport.publishes.length).toBe(1);

    h.transport.statusValue = 'disconnected';
    h.runtime.notifyTransportStatus('disconnected');
    expect(h.runtime.currentState).toBe('degraded');
    expect(h.runtime.currentStateReason).toBe('degraded-network-unavailable');
    h.capture.queue.push(makeBatch(h, { sequence: 2 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(2); // drain continues while degraded
    expect(h.runtime.getHealth().sync.pendingCount).toBe(1); // work retained, not lost

    h.transport.statusValue = 'connected';
    h.runtime.notifyTransportStatus('connected');
    await h.scheduler.advance(1); // fire the immediate flush timer
    await flush();
    expect(h.runtime.currentState).toBe('running');
    expect(h.runtime.getHealth().sync.pendingCount).toBe(0);
    expect(h.transport.publishes.length).toBe(2);
  });

  test('persistence failure rejects the batch and degrades with a mapped reason', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.persistence.commitResult = { ok: false, reason: 'database is locked' };
    h.capture.queue.push(makeBatch(h, { sequence: 1 }));
    await h.scheduler.advance(5_000);
    expect(h.runtime.currentState).toBe('degraded');
    expect(h.runtime.currentStateReason).toBe('degraded-storage-busy');
    expect(h.runtime.getHealth().rejectedEvidence.byReason['persistence-failed']).toBe(1);
    h.runtime.reportRecovery();
    expect(h.runtime.currentState).toBe('running');

    h.persistence.commitResult = { ok: false, reason: 'disk full' };
    h.capture.queue.push(makeBatch(h, { sequence: 2 }));
    await h.scheduler.advance(5_000);
    expect(h.runtime.currentStateReason).toBe('degraded-storage-full');
  });

  test('sync publish retries with deterministic bounded backoff', async () => {
    const h = makeHarness({ transport: 'connected' });
    await startToRunning(h);
    h.transport.publishResult = { ok: false, reason: 'peer-busy', retryable: true };
    h.capture.queue.push(makeBatch(h, { sequence: 1 }));
    await h.scheduler.advance(5_000); // commit + first publish (delay 0)
    expect(h.transport.publishes.length).toBe(1);
    expect(h.runtime.getHealth().sync.consecutiveFailures).toBe(1);
    // backoffDelayMs(1) = 1000 + 37 = 1037
    await h.scheduler.advance(1_037);
    expect(h.transport.publishes.length).toBe(2);
    expect(h.runtime.getHealth().sync.consecutiveFailures).toBe(2);
    // Non-retryable failure stops retrying until reconnect.
    h.transport.publishResult = { ok: false, reason: 'enrollment-revoked', retryable: false };
    await h.scheduler.advance(60_000);
    expect(h.runtime.getHealth().sync.status).toBe('unavailable');
    const countBefore = h.transport.publishes.length;
    await h.scheduler.advance(60_000);
    expect(h.transport.publishes.length).toBe(countBefore);
    h.runtime.notifyTransportStatus('disconnected');
    h.transport.statusValue = 'connected';
    h.runtime.notifyTransportStatus('connected');
    await flush();
    expect(h.runtime.getHealth().sync.status).not.toBe('unavailable');
  });

  test('device shutdown lifecycle event stops the runtime', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.runtime.notifyLifecycle('device-shutdown');
    await flush();
    await flush();
    expect(h.runtime.currentState).toBe('disabled');
    expect(h.persistence.closeCount).toBe(1);
  });

  test('stop during initializing discards the late initialization', async () => {
    const h = makeHarness();
    const gate = new Gate();
    h.persistence.openHook = () => gate.wait();
    const startPromise = h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('initializing');
    await h.runtime.stop('shutdown');
    gate.open();
    await startPromise;
    await flush();
    expect(h.runtime.currentState).toBe('disabled');
    expect(h.capture.startCount).toBe(0);
    expect(h.clock.requestCalibrationCalls).toBe(0);
    expect(h.scheduler.timerCount).toBe(0);
  });

  test('every active state supports stop (account retirement and shutdown)', async () => {
    const scenarios: Array<{
      name: RuntimeState;
      reach: (h: Harness) => Promise<RuntimeState>;
    }> = [
      {
        name: 'waiting-for-permission',
        reach: async h => {
          h.capture.permission = 'denied';
          await h.runtime.start();
          await flush();
          return h.runtime.currentState;
        },
      },
      {
        name: 'calibrating',
        reach: async h => {
          const gate = new Gate();
          h.clock.requestCalibration = async () => {
            await gate.wait();
            return { accepted: false as const, reason: 'authority-unreachable' };
          };
          await h.runtime.start();
          await flush();
          const state = h.runtime.currentState;
          gate.open();
          return state;
        },
      },
      {
        name: 'running',
        reach: async h => {
          await startToRunning(h);
          return h.runtime.currentState;
        },
      },
      {
        name: 'degraded',
        reach: async h => {
          await startToRunning(h);
          h.runtime.reportDegradation('peer-unavailable');
          return h.runtime.currentState;
        },
      },
      {
        name: 'suspended',
        reach: async h => {
          await startToRunning(h);
          h.runtime.notifyLifecycle('system-sleep');
          return h.runtime.currentState;
        },
      },
    ];
    for (const scenario of scenarios) {
      const h = makeHarness();
      const reached = await scenario.reach(h);
      expect(reached).toBe(scenario.name);
      await h.runtime.stop('shutdown');
      expect(h.runtime.currentState).toBe('disabled');
      expect(h.persistence.closeCount).toBe(1);
      expect(h.scheduler.timerCount).toBe(0);
      expect(h.capture.started).toBe(false);
      expect(h.clock.eraSnapshot().active).toBe(false);
      const health = h.runtime.getHealth();
      expect(health.account.active).toBe(false);
      expect(health.persistence.committedSnapshotCount).toBe(0);
    }
  });

  test('screen lock/unlock do not change runtime state', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.runtime.notifyLifecycle('screen-lock');
    expect(h.runtime.currentState).toBe('running');
    h.runtime.notifyLifecycle('screen-unlock');
    expect(h.runtime.currentState).toBe('running');
    expect(h.logs.some(l => l.includes('screen-lock'))).toBe(true);
  });
});

// ------------------------------------------- D. evidence pipeline integrity

describe('runtime evidence pipeline (delegates to real qualification)', () => {
  test('qualified evidence is persisted with authoritative alignment', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.queue.push(makeBatch(h, { sequence: 1 }));
    await h.scheduler.advance(5_000);

    expect(h.persistence.commits.length).toBe(1);
    const commit = h.persistence.commits[0]!;
    // The window and spans must equal the authoritative Phase 5B.2A alignment
    // of the same observation bracket — proving delegation, not reimplementation.
    const anchor = h.clock.currentAnchor()!;
    const expected = alignMonotonicInterval(anchor, 'boot-A', 1_500, 2_500, POLICY, 0, 0)!;
    expect(commit.window).toEqual({ startMs: expected.startEpochMs, endMs: expected.endEpochMs });
    expect(commit.snapshots.length).toBe(1);
    const snapshot = commit.snapshots[0]!;
    expect(snapshot.version).toBe(2);
    expect(snapshot.deviceType).toBe('desktop');
    expect(snapshot.spans).toEqual([
      { startMs: expected.startEpochMs, endMs: expected.endEpochMs, state: 'active' },
    ]);
    expect(snapshot.clockUncertaintyMs).toBe(expected.uncertaintyMs);
    const health = h.runtime.getHealth();
    expect(health.persistence.committedSnapshotCount).toBe(1);
    expect(health.qualification.qualifiedBatchCount).toBe(1);
    expect(health.persistence.lastCommitMonoMs).toBeGreaterThanOrEqual(BASE_MONO);
    expect(health.rejectedEvidence.total).toBe(0);
  });

  test('replayed batches cannot double count (sequence regression rejected)', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.queue.push(makeBatch(h, { sequence: 1 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(1);
    h.capture.queue.push(makeBatch(h, { sequence: 1 })); // identical retry
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(1);
    expect(h.runtime.getHealth().rejectedEvidence.byReason['sequence-regression']).toBe(1);
    h.capture.queue.push(makeBatch(h, { sequence: 2 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(2);
  });

  test('batches from another account, enrollment, era, or shape fail closed', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const cases: Array<{ batch: CapturedEvidenceBatch; reason: string }> = [
      { batch: makeBatch(h, { accountScope: 'scope-someone-else' }), reason: 'account-mismatch' },
      { batch: makeBatch(h, { sessionToken: 'token-previous-lease' }), reason: 'session-token-mismatch' },
      { batch: makeBatch(h, { enrollmentGeneration: 0 }), reason: 'enrollment-stale' },
      { batch: makeBatch(h, { clockId: 'boot-Z' }), reason: 'clock-era-mismatch' },
      {
        batch: { ...makeBatch(h), extraField: 'x' } as unknown as CapturedEvidenceBatch,
        reason: 'malformed-batch',
      },
      {
        batch: makeBatch(h, { observations: [makeObservation({ appId: 'leak' })] }),
        reason: 'malformed-batch',
      },
    ];
    let sequence = 10;
    for (const c of cases) {
      h.capture.queue.push({ ...c.batch, sequence: sequence++ });
    }
    // One batch is consumed per drain tick; give every case a tick.
    await h.scheduler.advance(6 * 5_000 + 1_000);
    expect(h.persistence.commits.length).toBe(0);
    const byReason = h.runtime.getHealth().rejectedEvidence.byReason;
    for (const c of cases) {
      expect(byReason[c.reason] ?? 0).toBeGreaterThan(0);
    }
    expect(h.runtime.currentState).toBe('running'); // rejections alone never degrade state
  });

  test('evidence older than the verified anchor stays unaligned, never fabricated', async () => {
    const h = makeHarness();
    await startToRunning(h);
    // Observation bracket predates the anchor's received mono timestamp.
    h.capture.queue.push(
      makeBatch(h, {
        sequence: 1,
        windowStartMonoMs: 500,
        windowEndMonoMs: 900,
        capturedAtMonoMs: 900,
        observations: [makeObservation({ monoStartMs: 500, monoEndMs: 900 })],
      }),
    );
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(0);
    const health = h.runtime.getHealth();
    expect(health.qualification.unalignedBatchCount).toBe(1);
    expect(health.qualification.qualifiedBatchCount).toBe(0);
    expect(health.rejectedEvidence.total).toBe(0);
    expect(h.runtime.currentState).toBe('running');
  });

  test('missing authority evidence leaves calibration unavailable and nothing persisted', async () => {
    const h = makeHarness();
    h.clock.anchorAvailable = false;
    await h.runtime.start();
    await flush();
    expect(h.runtime.currentState).toBe('degraded');
    expect(h.runtime.currentStateReason).toBe('degraded-clock-unavailable');
    const health = h.runtime.getHealth();
    expect(health.clock.calibration).toBe('none');
    expect(health.persistence.committedSnapshotCount).toBe(0);
    expect(health.qualification.qualifiedBatchCount).toBe(0);
  });

  test('commits during an outstanding publish survive its acknowledgement', async () => {
    const h = makeHarness({ transport: 'connected' });
    await startToRunning(h);
    const gate = new Gate();
    h.transport.publishHook = () => gate.wait();
    h.capture.queue.push(makeBatch(h), makeBatch(h, { sequence: 2 }));
    await h.scheduler.advance(5000);
    expect(h.transport.publishes).toHaveLength(1);
    await h.scheduler.advance(5000);
    expect(h.persistence.commits).toHaveLength(2);
    h.transport.publishHook = undefined;
    gate.open();
    await flush();
    await h.scheduler.advance(1);
    expect(h.transport.publishes.map(p => p.count)).toEqual([1, 1]);
    expect(h.runtime.getHealth().sync.pendingCount).toBe(0);
  });

  test('a lost producer receipt retries only the acknowledgement', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.ackShouldThrow = true;
    h.capture.queue.push(makeBatch(h));
    await h.scheduler.advance(5000);
    expect(h.persistence.commits).toHaveLength(1);
    expect(h.capture.ackedSequences).toEqual([]);
    h.capture.ackShouldThrow = false;
    await h.scheduler.advance(5000);
    expect(h.capture.ackedSequences).toEqual([1]);
    expect(h.persistence.commits).toHaveLength(1);
  });

  test('a zero-count commit cannot acknowledge the producer', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.persistence.commitResult = { ok: true, value: { committedCount: 0 } };
    h.capture.queue.push(makeBatch(h));
    await h.scheduler.advance(5000);
    expect(h.capture.ackedSequences).toEqual([]);
    expect(h.runtime.getHealth().sync.pendingCount).toBe(0);
  });

  test('failed persistence leaves the same sequence eligible for retry', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const batch = makeBatch(h, { sequence: 1 });
    h.persistence.commitResult = { ok: false, reason: 'storage-busy' };
    h.capture.queue.push(batch);
    await h.scheduler.advance(5000);
    expect(h.capture.ackedSequences).toEqual([]);
    h.runtime.reportRecovery();
    h.persistence.commitResult = { ok: true, value: { committedCount: 1 } };
    h.capture.queue.push(batch);
    await h.scheduler.advance(5000);
    expect(h.capture.ackedSequences).toEqual([1]);
    expect(h.persistence.commits).toHaveLength(1);
  });

  test('producer acknowledgement follows durable commit only (Phase 5C.3)', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.queue.push(makeBatch(h, { sequence: 7 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(1);
    expect(h.capture.ackedSequences).toEqual([7]);

    // Commit failure must NOT acknowledge (safe identical retry stays available).
    h.persistence.commitResult = { ok: false, reason: 'database is locked' };
    h.capture.queue.push(makeBatch(h, { sequence: 8 }));
    await h.scheduler.advance(5_000);
    expect(h.capture.ackedSequences).toEqual([7]);
    h.runtime.reportRecovery();

    // Rejected batches must NOT acknowledge.
    h.persistence.commitResult = { ok: true, value: { committedCount: 1 } };
    h.capture.queue.push(makeBatch(h, { sequence: 8, accountScope: 'scope-someone-else' }));
    await h.scheduler.advance(5_000);
    expect(h.capture.ackedSequences).toEqual([7]);

    // A throwing acknowledgement hook is contained (batch stays unacked upstream).
    h.capture.ackShouldThrow = true;
    h.capture.queue.push(makeBatch(h, { sequence: 9 }));
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(2);
    expect(h.capture.ackedSequences).toEqual([7]);
    expect(h.runtime.currentState).toBe('running');
  });

  test('interactive and wall-only observations never become activity', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.queue.push(
      makeBatch(h, {
        sequence: 1,
        observations: [
          makeObservation({ kind: 'device-state-interactive' }),
          makeObservation({
            kind: 'foreground-active',
            evidenceQuality: 'wall-only',
            clockId: null,
            monoStartMs: null,
            monoEndMs: null,
            reason: 'pre-era-wall-only',
          }),
        ],
      }),
    );
    await h.scheduler.advance(5_000);
    expect(h.persistence.commits.length).toBe(0);
    const health = h.runtime.getHealth();
    expect(health.persistence.committedSnapshotCount).toBe(0);
    expect(health.rejectedEvidence.total).toBe(0); // honest unknowns, not rejections
    expect(health.qualification.unalignedBatchCount).toBe(1);
  });
});

// -------------------------------------------------------------- E. health

describe('runtime health contract', () => {
  test('health report shape matches the contract and leaks no identifiers', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const health = h.runtime.getHealth();
    expect(Object.keys(health).sort()).toEqual([...HEALTH_TOP_LEVEL_FIELDS].sort());
    for (const section of ['account', 'capture', 'clock', 'persistence', 'sync', 'qualification', 'rejectedEvidence', 'recovery'] as const) {
      expect(Object.keys(health[section]).sort()).toEqual(
        [...(fixture.healthContract[section] as string[])].sort(),
      );
    }

    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain('scope-alice-0001');
    expect(serialized).not.toContain('token-alice-0001');
    expect(serialized).not.toContain('device-desktop-01');
    expect(health.account.active).toBe(true);
    expect(health.state).toBe('running');
    expect(health.clock.calibration).toBe('valid');
    expect(health.capture.health).toBe('healthy');
    expect(health.sync.status).toBe('idle');
  });

  test('health reflects degraded capture and unknown coverage honestly', async () => {
    const h = makeHarness();
    await startToRunning(h);
    h.capture.healthState = 'degraded';
    h.capture.unknownCoverageMs = 42_000;
    const health = h.runtime.getHealth();
    expect(health.capture.health).toBe('degraded');
    expect(health.unknownCoverageMs).toBe(42_000);
  });

  test('state change notifications follow the contract sequence', async () => {
    const h = makeHarness();
    await startToRunning(h);
    const sequence = h.stateChanges.map(c => c.state);
    expect(sequence).toEqual([
      'initializing',
      'waiting-for-permission',
      'calibrating',
      'running',
    ]);
    for (const change of h.stateChanges) {
      expect((fixture.stateReasons as string[]).includes(change.reason ?? '') || change.reason === null).toBe(
        true,
      );
    }
  });
});