/**
 * Measurement runtime coordinator (Phase 5C.1).
 *
 * Owns the measurement pipeline lifecycle — start/stop, account ownership,
 * permission and capability checks, capture lifecycle, clock readiness,
 * persistence scheduling, synchronization scheduling, cancellation, and
 * cleanup — and delegates every calculation to existing components:
 * observation qualification reuses the Phase 5B.2E algorithm, clock alignment
 * reuses the Phase 5B.2A algorithms through the ClockPort, and durability is
 * owned by the PersistencePort. This module contains no metric calculation
 * logic, no platform imports, and no network I/O.
 *
 * Lifecycle protections:
 * - Every async operation is bound to a generation and an account context;
 *   results from retired generations or revoked contexts are discarded.
 * - start() is idempotent (one runtime, one init); stop() is idempotent.
 * - Failed initialization leaves no background work running.
 * - Account retirement (logout/switch) revokes the context, invalidates the
 *   clock era, stops capture, cancels scheduled work, and resets
 *   account-scoped diagnostics so no previous-account evidence leaks.
 *
 * Mirrored by `cognitrack-mobile/lib/core/runtime/measurement_runtime.dart`.
 */
import {
  qualifyObservations,
  type QualificationResult,
} from '../metrics/observationQualification';
import type {
  ActivitySnapshot,
  ClockPolicy,
  TimelineWindow,
} from '../metrics/activityTimeline';
import type {
  CalibrationStatus,
  ClockEraInvalidationReason,
  ClockEraSnapshot,
  VerifiedTimeAnchor,
} from '../metrics/clockProvenance';
import {
  DEGRADE_REASONS,
  RUNTIME_TRANSITIONS,
  STABLE_STATES,
  STOP_REASONS,
  stateReasonFor,
  transitionRuntimeState,
  type DegradeReason,
  type RuntimeEvent,
  type RuntimeState,
  type StateReason,
  type StopReason,
} from './runtimeState';
import {
  BATCH_ENVELOPE_FIELDS,
  type CapturedEvidenceBatch,
  type CaptureHealthReport,
  type CaptureLifecycleEvent,
  type CapturePermissionState,
  type CapturePort,
  type ClockPort,
  type MeasurementAccountContext,
  type PersistencePort,
  type PortResult,
  type SchedulerHandle,
  type SchedulerPort,
  type TransportPort,
  type TransportStatus,
} from './runtimePorts';
import {
  type CalibrationHealthState,
  type RecoveryStatusState,
  type RuntimeHealthReport,
  type SyncStatusState,
} from './runtimeHealth';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const DEFAULT_DRAIN_INTERVAL_MS = 5_000;
const DEFAULT_SYNC_BACKOFF_BASE_MS = 1_000;
const DEFAULT_SYNC_BACKOFF_MAX_MS = 60_000;
const DEFAULT_MAX_SYNC_FAILURES = 8;

export type QualificationFn = typeof qualifyObservations;

export interface MeasurementRuntimeDependencies {
  capture: CapturePort;
  clock: ClockPort;
  persistence: PersistencePort;
  transport: TransportPort;
  scheduler: SchedulerPort;
  /** Returns the currently verified account context, or null when signed out. */
  currentAccount: () => MeasurementAccountContext | null;
  /** Injectable qualification algorithm; defaults to the Phase 5B.2E implementation. */
  qualify?: QualificationFn;
  onStateChange?: (state: RuntimeState, reason: StateReason | null) => void;
  /** Structured, privacy-safe diagnostics sink. Tokens only; never raw content. */
  log?: (message: string) => void;
}

export interface MeasurementRuntimeOptions {
  clockPolicy: ClockPolicy;
  /** Evidence drain cadence while the runtime is processing. Default 5000 ms. */
  drainIntervalMs?: number;
  /** Bounded exponential backoff base for peer synchronization. Default 1000 ms. */
  syncBackoffBaseMs?: number;
  /** Backoff ceiling. Default 60000 ms. */
  syncBackoffMaxMs?: number;
  /** Consecutive publish failures before sync reports unavailable. Default 8. */
  maxSyncConsecutiveFailures?: number;
}

type EnvelopeValidation =
  | { ok: true; value: CapturedEvidenceBatch }
  | { ok: false };

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SAFE_INT;
}

/** Strict exact-key envelope decoder. Malformed or privacy-leaking records fail closed. */
function validateBatchEnvelope(batch: unknown): EnvelopeValidation {
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) return { ok: false };
  const obj = batch as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => k !== 'replacesFromMonoMs');
  if ('replacesFromMonoMs' in obj && (!isSafeInt(obj.replacesFromMonoMs) ||
      obj.replacesFromMonoMs > (obj.windowEndMonoMs as number))) return { ok: false };
  if (
    keys.length !== BATCH_ENVELOPE_FIELDS.length ||
    !BATCH_ENVELOPE_FIELDS.every(k => Object.prototype.hasOwnProperty.call(obj, k))
  ) {
    return { ok: false };
  }
  if (typeof obj.accountScope !== 'string' || !ID_PATTERN.test(obj.accountScope)) return { ok: false };
  if (typeof obj.sessionToken !== 'string' || !ID_PATTERN.test(obj.sessionToken)) return { ok: false };
  if (!isSafeInt(obj.enrollmentGeneration)) return { ok: false };
  if (!isSafeInt(obj.sequence) || obj.sequence === 0) return { ok: false };
  if (obj.clockId !== null && (typeof obj.clockId !== 'string' || !ID_PATTERN.test(obj.clockId))) {
    return { ok: false };
  }
  if (!isSafeInt(obj.windowStartMonoMs) || !isSafeInt(obj.windowEndMonoMs) || !isSafeInt(obj.capturedAtMonoMs)) {
    return { ok: false };
  }
  if (
    (obj.windowEndMonoMs as number) < (obj.windowStartMonoMs as number) ||
    (obj.capturedAtMonoMs as number) < (obj.windowEndMonoMs as number)
  ) {
    return { ok: false };
  }
  if (!Array.isArray(obj.observations)) return { ok: false };
  return { ok: true, value: obj as unknown as CapturedEvidenceBatch };
}

function mapPersistenceFailure(reason: string): DegradeReason {
  if (/full|quota|no-space/i.test(reason)) return 'storage-full';
  if (/encrypt|key|cipher/i.test(reason)) return 'encryption-invalid';
  return 'storage-busy';
}

/**
 * Deterministic jitter for the 5C.1 sync skeleton: the full retry
 * classification (temporary vs authentication vs permanent) is Phase 5C.6.
 */
function backoffDelayMs(failures: number, baseMs: number, maxMs: number): number {
  const exponential = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, failures - 1)));
  const jitter = (failures * 37) % 100;
  return Math.min(maxMs, exponential + jitter);
}

export class MeasurementRuntime {
  private readonly qualify: QualificationFn;
  private readonly drainIntervalMs: number;
  private readonly syncBackoffBaseMs: number;
  private readonly syncBackoffMaxMs: number;
  private readonly maxSyncConsecutiveFailures: number;

  private generation = 0;
  private state: RuntimeState = 'disabled';
  private reason: StateReason | null = null;
  private stableBeforeDegraded: RuntimeState | null = null;
  private degradeCause: DegradeReason | null = null;
  private context: MeasurementAccountContext | null = null;
  private initPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private initFailureReason: StateReason | null = null;

  private drainHandle: SchedulerHandle | null = null;
  private syncHandle: SchedulerHandle | null = null;
  private drainInFlight = false;
  private syncInFlight = false;
  private captureEpoch = 0;
  private calibrationInFlight = false;
  private captureStarted = false;
  private transportStatus: TransportStatus = 'disconnected';
  private syncUnavailable = false;

  private committedSnapshotCount = 0;
  private rejectedBatchCount = 0;
  private rejectedByReason = new Map<string, number>();
  private qualifiedCount = 0;
  private unalignedCount = 0;
  private unavailableCount = 0;
  private lastCommitMonoMs: number | null = null;
  private lastSequence = 0;
  private revisionCounter = 0;
  private pendingAck: number | null = null;
  // Destructive readers (desktop) cannot redeliver a failed write themselves.
  private retryBatch: CapturedEvidenceBatch | null = null;
  private pendingSnapshots: ActivitySnapshot[] = [];
  private lastSuccessMonoMs: number | null = null;
  private consecutiveSyncFailures = 0;
  private staleCallbacksDropped = 0;
  private recoveryAttempts = 0;
  private recoveryStatus: RecoveryStatusState = 'idle';
  private ignoredEventCount = 0;

  constructor(
    private readonly deps: MeasurementRuntimeDependencies,
    private readonly options: MeasurementRuntimeOptions,
  ) {
    this.qualify = deps.qualify ?? qualifyObservations;
    this.drainIntervalMs = options.drainIntervalMs ?? DEFAULT_DRAIN_INTERVAL_MS;
    this.syncBackoffBaseMs = options.syncBackoffBaseMs ?? DEFAULT_SYNC_BACKOFF_BASE_MS;
    this.syncBackoffMaxMs = options.syncBackoffMaxMs ?? DEFAULT_SYNC_BACKOFF_MAX_MS;
    this.maxSyncConsecutiveFailures =
      options.maxSyncConsecutiveFailures ?? DEFAULT_MAX_SYNC_FAILURES;
    if (!Number.isSafeInteger(this.drainIntervalMs) || this.drainIntervalMs <= 0) {
      throw new Error('Invalid drainIntervalMs');
    }
    if (!Number.isSafeInteger(this.syncBackoffBaseMs) || this.syncBackoffBaseMs <= 0) {
      throw new Error('Invalid syncBackoffBaseMs');
    }
    if (
      !Number.isSafeInteger(this.syncBackoffMaxMs) ||
      this.syncBackoffMaxMs < this.syncBackoffBaseMs
    ) {
      throw new Error('Invalid syncBackoffMaxMs');
    }
    if (
      !Number.isSafeInteger(this.maxSyncConsecutiveFailures) ||
      this.maxSyncConsecutiveFailures < 1
    ) {
      throw new Error('Invalid maxSyncConsecutiveFailures');
    }
  }

  get currentState(): RuntimeState {
    return this.state;
  }

  get currentStateReason(): StateReason | null {
    return this.reason;
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Start the runtime for the currently verified account. Idempotent: a
   * second call while initializing returns the same initialization; calls in
   * any other active state are ignored. Failed initialization leaves no
   * background work running.
   */
  async start(): Promise<void> {
    if (this.state === 'initializing' && this.initPromise) {
      return this.initPromise;
    }
    if (this.state !== 'disabled') {
      this.log(`runtime-start-ignored:${this.state}`);
      return;
    }
    const ctx = this.deps.currentAccount();
    this.generation++;
    const gen = this.generation;
    this.applyEvent({ type: 'start' });
    if (!ctx || !ctx.isCurrent()) {
      this.initFailureReason = 'init-no-account';
      this.applyEvent({ type: 'init-failed' });
      return;
    }
    this.context = ctx;
    this.initPromise = this.doInit(gen, ctx);
    return this.initPromise;
  }

  private async doInit(gen: number, ctx: MeasurementAccountContext): Promise<void> {
    try {
      const opened = await this.deps.persistence.open(ctx);
      if (!this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      if (!opened.ok) {
        this.initFailureReason = 'init-storage-failed';
        this.applyEvent({ type: 'init-failed' });
        return;
      }
      try {
        this.deps.clock.beginEra({
          scopeKey: ctx.scopeKey,
          sessionToken: ctx.sessionToken,
          monoMs: this.deps.scheduler.now(),
          wallMs: this.deps.scheduler.wallNow(),
        });
      } catch {
        if (!this.isGenerationCurrent(gen, ctx)) {
          this.dropStale();
          return;
        }
        this.initFailureReason = 'init-error';
        this.applyEvent({ type: 'init-failed' });
        return;
      }
      this.syncTransportStatusFromPort();
      this.applyEvent({ type: 'init-succeeded' });
      this.refreshPermissionsInternal();
    } catch {
      if (!this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      this.initFailureReason = 'init-error';
      this.applyEvent({ type: 'init-failed' });
    } finally {
      if (this.generation === gen) this.initPromise = null;
    }
  }

  /**
   * Stop the runtime and release all resources. Idempotent and safe to call
   * twice; concurrent callers await the same completion. Every active state
   * supports this, which is how account retirement and shutdown are served.
   */
  async stop(reason: StopReason): Promise<void> {
    if (!STOP_REASONS.includes(reason)) {
      this.log('runtime-stop-invalid-reason');
      return;
    }
    if (this.state === 'disabled') return;
    if (this.state === 'stopping') {
      if (this.stopPromise) await this.stopPromise;
      return;
    }
    // Invalidate every in-flight callback immediately.
    this.generation++;
    const gen = this.generation;
    this.applyEvent({ type: 'stop', reason });
    const promise = (async () => {
      try {
        await this.deps.persistence.close();
      } catch {
        this.log('runtime-close-error');
      }
      if (this.generation === gen) {
        this.applyEvent({ type: 'stopped' });
      }
    })();
    this.stopPromise = promise;
    await promise;
  }

  async shutdown(): Promise<void> {
    await this.stop('shutdown');
  }

  async logout(): Promise<void> {
    await this.stop('logout');
  }

  async disable(): Promise<void> {
    await this.stop('feature-disabled');
  }

  /**
   * Account switch: retire the current account (revoking its context,
   * invalidating its clock era, and discarding in-flight work), then start
   * fresh for whatever account is now current. Previous-account evidence can
   * never reach the new account's pipeline.
   */
  async switchAccount(): Promise<void> {
    if (this.state !== 'disabled') {
      await this.stop('account-switch');
    }
    await this.start();
  }

  // ------------------------------------------------------- lifecycle events

  /**
   * Forward OS/native lifecycle notifications. Lock/unlock are evidence-level
   * concerns owned by the capture producers (Phase 5C.2/5C.3); sleep, resume,
   * permission loss, clock discontinuity, and shutdown change runtime state.
   */
  notifyLifecycle(event: CaptureLifecycleEvent): void {
    switch (event) {
      case 'system-sleep':
        if (
          this.state === 'running' ||
          this.state === 'degraded' ||
          this.state === 'calibrating'
        ) {
          this.applyEvent({ type: 'suspend', reason: 'device-sleep' });
        }
        break;
      case 'system-resume':
        if (this.state === 'suspended') {
          this.applyEvent({ type: 'resume' });
        }
        break;
      case 'permission-lost':
        if (
          this.state === 'suspended' ||
          this.state === 'running' ||
          this.state === 'degraded' ||
          this.state === 'calibrating'
        ) {
          this.applyEvent({ type: 'permission-lost' });
        }
        break;
      case 'clock-discontinuity':
        if (
          this.state === 'running' ||
          this.state === 'degraded' ||
          this.state === 'calibrating'
        ) {
          this.applyEvent({ type: 'clock-invalidated' });
        }
        break;
      case 'device-shutdown':
        void this.stop('shutdown');
        break;
      case 'screen-lock':
      case 'screen-unlock':
        this.log(`runtime-lifecycle:${event}`);
        break;
    }
  }

  /** Re-check capture permission (e.g. after the user grants access). */
  notifyPermissionChanged(): void {
    this.refreshPermissionsInternal();
  }

  /**
   * Reconcile the cached transport status with the port (source of truth).
   * Called at initialization and on every drain tick so connectivity changes
   * are noticed even without an explicit app notification.
   */
  private syncTransportStatusFromPort(): void {
    let status: TransportStatus;
    try {
      status = this.deps.transport.status();
    } catch {
      return;
    }
    if (status !== this.transportStatus) {
      this.notifyTransportStatus(status);
    }
  }

  /** Transport connectivity changed (peer link or network). */
  notifyTransportStatus(status: TransportStatus): void {
    if (this.transportStatus === status) return;
    const previous = this.transportStatus;
    this.transportStatus = status;
    if (status === 'connected') {
      this.syncUnavailable = false;
      this.consecutiveSyncFailures = 0;
      if (this.state === 'degraded' && this.degradeCause === 'network-unavailable') {
        this.applyEvent({ type: 'recovered' });
      }
      this.scheduleSyncFlush();
    } else if (previous === 'connected') {
      if (this.state === 'running') {
        this.applyEvent({ type: 'degrade', reason: 'network-unavailable' });
      }
      // Committed pending work is retained; no loss on disconnect.
    }
  }

  /** Explicit degradation hook for storage/encryption/peer failures (5C.8 policies). */
  reportDegradation(reason: DegradeReason): void {
    if (!DEGRADE_REASONS.includes(reason)) {
      this.log('runtime-degrade-invalid-reason');
      return;
    }
    this.applyEvent({ type: 'degrade', reason });
  }

  /** Explicit recovery hook; only legal from degraded. */
  reportRecovery(): void {
    this.applyEvent({ type: 'recovered' });
  }

  // ------------------------------------------------------------ state machine

  private isGenerationCurrent(gen: number, ctx: MeasurementAccountContext | null): boolean {
    return gen === this.generation && ctx !== null && ctx === this.context && ctx.isCurrent();
  }

  private applyEvent(event: RuntimeEvent): boolean {
    const outcome = transitionRuntimeState(this.state, event, this.stableBeforeDegraded);
    if (!outcome.allowed || outcome.next === null) {
      this.ignoredEventCount++;
      this.log(`runtime-ignored-event:${event.type}:${this.state}`);
      return false;
    }
    const previous = this.state;
    const next = outcome.next;

    if (next === 'degraded' && previous !== 'degraded') {
      this.stableBeforeDegraded = STABLE_STATES.includes(previous) ? previous : null;
      this.degradeCause =
        event.type === 'degrade'
          ? (event.reason as DegradeReason)
          : previous === 'calibrating'
            ? 'clock-unavailable'
            : this.degradeCause;
    } else if (next !== 'degraded') {
      this.stableBeforeDegraded = null;
      this.degradeCause = null;
    }

    this.state = next;
    this.reason = stateReasonFor(next, event);
    if (event.type === 'init-failed' && this.reason === null) {
      this.reason = this.initFailureReason;
    }

    switch (event.type) {
      case 'permission-granted':
      case 'resume':
        this.startOrResumeCapture();
        break;
      case 'suspend':
        this.invalidateCapture('suspend-resume');
        break;
      case 'clock-invalidated':
        this.invalidateCapture('clock-discontinuity');
        break;
      case 'permission-lost':
        this.invalidateCapture('session-ended');
        this.stopCapture('permission-lost');
        break;
      case 'stop':
        this.onEnterStopping(event.reason as StopReason);
        break;
      case 'stopped':
        this.resetAccountScopedState();
        break;
      case 'init-failed':
        this.onEnterInitFailed();
        break;
      default:
        break;
    }

    this.updateDrainTimer();
    this.deps.onStateChange?.(this.state, this.reason);
    this.log(`runtime-state:${this.state}:${this.reason ?? 'none'}`);
    return true;
  }

  private startOrResumeCapture(): void {
    const ctx = this.context;
    if (!ctx) return;
    if (!this.captureStarted) {
      this.captureStarted = true;
      try {
        this.deps.capture.start(ctx);
      } catch {
        this.log('runtime-capture-start-error');
        this.applyEvent({ type: 'permission-lost' });
        return;
      }
    }
    try {
      // The desktop recorder may have rotated the shared era on resume.
      if (!this.deps.clock.eraSnapshot().active) {
        this.deps.clock.beginEra({
          scopeKey: ctx.scopeKey,
          sessionToken: ctx.sessionToken,
          monoMs: this.deps.scheduler.now(),
          wallMs: this.deps.scheduler.wallNow(),
        });
      }
    } catch {
      this.log('runtime-era-begin-error');
      this.applyEvent({ type: 'clock-unavailable' });
      return;
    }
    void this.attemptCalibration(this.generation, ctx);
  }

  private invalidateCapture(reason: ClockEraInvalidationReason): void {
    // Permission and sleep can change without changing the account generation.
    this.captureEpoch++;
    this.retryBatch = null;
    this.calibrationInFlight = false;
    this.recoveryStatus = 'idle';
    try {
      this.deps.clock.invalidateEra(reason);
    } catch {
      this.log('runtime-era-invalidate-error');
    }
  }

  private onEnterStopping(reason: StopReason): void {
    this.clearDrainTimer();
    this.clearSyncTimer();
    this.stopCapture(`stop-${reason}`);
    const eraReason: ClockEraInvalidationReason =
      reason === 'logout' || reason === 'account-switch' ? 'account-changed' : 'session-ended';
    try {
      this.deps.clock.invalidateEra(eraReason);
    } catch {
      this.log('runtime-era-invalidate-error');
    }
  }

  private onEnterInitFailed(): void {
    // Defensive: a failed initialization must leave no background work.
    this.clearDrainTimer();
    this.clearSyncTimer();
    this.stopCapture('init-failed');
    this.resetAccountScopedState();
  }

  private resetAccountScopedState(): void {
    this.context = null;
    this.stableBeforeDegraded = null;
    this.degradeCause = null;
    this.captureStarted = false;
    this.committedSnapshotCount = 0;
    this.rejectedBatchCount = 0;
    this.rejectedByReason.clear();
    this.qualifiedCount = 0;
    this.unalignedCount = 0;
    this.unavailableCount = 0;
    this.lastCommitMonoMs = null;
    this.lastSequence = 0;
    this.revisionCounter = 0;
    this.pendingAck = null;
    this.retryBatch = null;
    this.pendingSnapshots = [];
    this.lastSuccessMonoMs = null;
    this.consecutiveSyncFailures = 0;
    this.syncUnavailable = false;
    this.staleCallbacksDropped = 0;
    this.recoveryAttempts = 0;
    this.recoveryStatus = 'idle';
    this.drainInFlight = false;
    this.syncInFlight = false;
    this.calibrationInFlight = false;
    this.ignoredEventCount = 0;
    this.initFailureReason = null;
  }

  private stopCapture(reason: string): void {
    if (!this.captureStarted) return;
    this.captureStarted = false;
    try {
      this.deps.capture.stop(reason);
    } catch {
      this.log('runtime-capture-stop-error');
    }
  }

  private dropStale(): void {
    this.staleCallbacksDropped++;
    this.log('runtime-stale-callback-dropped');
  }

  private log(message: string): void {
    this.deps.log?.(message);
  }

  // -------------------------------------------------------------- calibration

  private refreshPermissionsInternal(): void {
    if (this.state !== 'waiting-for-permission' || !this.context) return;
    let permission: CapturePermissionState;
    try {
      permission = this.deps.capture.permissionState();
    } catch {
      permission = 'unavailable';
    }
    if (permission === 'granted') {
      this.applyEvent({ type: 'permission-granted' });
    }
  }

  private async attemptCalibration(gen: number, ctx: MeasurementAccountContext): Promise<void> {
    if (this.calibrationInFlight) return;
    const epoch = this.captureEpoch;
    this.calibrationInFlight = true;
    this.recoveryStatus = 'in-progress';
    this.recoveryAttempts++;
    try {
      const result = await this.deps.clock.requestCalibration();
      if (epoch !== this.captureEpoch || !this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      if (result.accepted) {
        this.recoveryStatus = 'idle';
        this.settleCalibration();
        return;
      }
      this.recoveryStatus = 'idle';
      this.log(`runtime-calibration-failed:${result.reason}`);
      if (this.state === 'calibrating') {
        this.applyEvent({ type: 'clock-unavailable' });
      }
    } catch {
      if (epoch !== this.captureEpoch || !this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      this.recoveryStatus = 'idle';
      this.log('runtime-calibration-error');
      if (this.state === 'calibrating') {
        this.applyEvent({ type: 'clock-unavailable' });
      }
    } finally {
      if (gen === this.generation && epoch === this.captureEpoch) this.calibrationInFlight = false;
    }
  }

  /**
   * After a successful calibration: leave degraded via recovered (or
   * clock-ready), then reach running once a valid anchor is installed.
   */
  private settleCalibration(): void {
    if (this.state === 'degraded') {
      this.applyEvent({ type: 'recovered' });
    }
    if (this.state === 'calibrating' && this.deps.clock.currentAnchor() !== null) {
      this.applyEvent({ type: 'clock-ready' });
    }
  }

  private async requestBackgroundRecalibration(
    gen: number,
    ctx: MeasurementAccountContext,
  ): Promise<void> {
    if (this.calibrationInFlight) return;
    const epoch = this.captureEpoch;
    this.calibrationInFlight = true;
    try {
      const result = await this.deps.clock.requestCalibration();
      if (epoch !== this.captureEpoch || !this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      this.log(result.accepted ? 'runtime-recalibrated' : `runtime-recalibration-failed:${result.reason}`);
    } catch {
      this.log('runtime-recalibration-error');
    } finally {
      if (gen === this.generation && epoch === this.captureEpoch) this.calibrationInFlight = false;
    }
  }

  // ------------------------------------------------------------------- drain

  private shouldDrain(): boolean {
    return (
      this.captureStarted &&
      (this.state === 'running' ||
        (this.state === 'degraded' && this.stableBeforeDegraded === 'running'))
    );
  }

  private updateDrainTimer(): void {
    if (this.shouldDrain() && this.drainHandle === null) {
      this.drainHandle = this.deps.scheduler.setInterval(() => {
        void this.runDrainCycle();
      }, this.drainIntervalMs);
    } else if (!this.shouldDrain() && this.drainHandle !== null) {
      this.clearDrainTimer();
    }
  }

  private clearDrainTimer(): void {
    if (this.drainHandle !== null) {
      this.deps.scheduler.clearInterval(this.drainHandle);
      this.drainHandle = null;
    }
  }

  private clearSyncTimer(): void {
    if (this.syncHandle !== null) {
      this.deps.scheduler.clearTimeout(this.syncHandle);
      this.syncHandle = null;
    }
  }

  private async runDrainCycle(): Promise<void> {
    const gen = this.generation;
    const ctx = this.context;
    if (!ctx || !this.isGenerationCurrent(gen, ctx)) {
      this.dropStale();
      return;
    }
    if (!this.shouldDrain()) return;
    if (this.drainInFlight) return; // slow polling: skip; coverage gaps are reported by capture health
    this.drainInFlight = true;
    try {
      this.syncTransportStatusFromPort();
      if (this.state === 'running') {
        let status: CalibrationStatus;
        try {
          status = this.deps.clock.calibrationStatus(this.deps.scheduler.now());
        } catch {
          status = { status: 'invalid-era', remainingMs: null };
        }
        if (status.status === 'expired' || status.status === 'invalid-era') {
          // Expired calibration suspends synchronized reporting (Phase 5C.4).
          this.applyEvent({ type: 'clock-invalidated' });
          return;
        }
        if (status.status === 'recalibrate-soon') {
          void this.requestBackgroundRecalibration(gen, ctx);
        }
      }
      // A lost producer receipt must not trigger a second storage commit.
      if (this.pendingAck !== null) {
        await this.acknowledgeCommitted(gen, ctx, this.pendingAck);
        return;
      }
      const epoch = this.captureEpoch;
      if (this.retryBatch && this.deps.capture.permissionState() !== 'granted') {
        this.applyEvent({ type: 'permission-lost' });
        return;
      }
      const batch = this.retryBatch ?? await this.deps.capture.drainEvidence(ctx);
      if (epoch !== this.captureEpoch || !this.shouldDrain() || !this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      if (!batch) return;
      this.retryBatch = null;
      await this.processBatch(ctx, batch);
    } catch {
      this.log('runtime-drain-error');
    } finally {
      if (gen === this.generation) this.drainInFlight = false;
    }
  }

  private rejectBatch(reason: string): void {
    this.rejectedBatchCount++;
    this.rejectedByReason.set(reason, (this.rejectedByReason.get(reason) ?? 0) + 1);
    this.log(`runtime-batch-rejected:${reason}`);
  }

  private async processBatch(ctx: MeasurementAccountContext, batch: CapturedEvidenceBatch): Promise<void> {
    const envelope = validateBatchEnvelope(batch);
    if (!envelope.ok) {
      this.rejectBatch('malformed-batch');
      return;
    }
    if (envelope.value.accountScope !== ctx.scopeKey) {
      this.rejectBatch('account-mismatch');
      return;
    }
    if (envelope.value.sessionToken !== ctx.sessionToken) {
      this.rejectBatch('session-token-mismatch');
      return;
    }
    if (envelope.value.enrollmentGeneration !== ctx.enrollmentGeneration) {
      this.rejectBatch('enrollment-stale');
      return;
    }
    if (envelope.value.sequence <= this.lastSequence) {
      // Duplicate/out-of-order delivery. Durable idempotent replay is owned
      // by the persistence port (Phase 5C.5); the runtime only orders.
      this.rejectBatch('sequence-regression');
      return;
    }
    let era: ClockEraSnapshot;
    try {
      era = this.deps.clock.eraSnapshot();
    } catch {
      this.rejectBatch('clock-era-mismatch');
      return;
    }
    if (!era.active || envelope.value.clockId !== era.clockId) {
      this.rejectBatch('clock-era-mismatch');
      return;
    }

    const anchor: VerifiedTimeAnchor | null = this.deps.clock.currentAnchor();
    const aligned = anchor
      ? this.deps.clock.alignWindow(envelope.value.windowStartMonoMs, envelope.value.windowEndMonoMs)
      : null;
    if (!anchor || !aligned) {
      this.unalignedCount++;
      this.log(
        anchor
          ? 'runtime-unaligned:anchor-expired-or-out-of-range'
          : 'runtime-unaligned:no-verified-time-anchor',
      );
      return;
    }

    const window: TimelineWindow = { startMs: aligned.startEpochMs, endMs: aligned.endEpochMs };
    let result: QualificationResult;
    try {
      result = this.qualify({
        device: { deviceId: ctx.deviceId, deviceType: ctx.deviceType },
        window,
        revision: this.revisionCounter + 1,
        observations: envelope.value.observations,
        anchor,
        policy: this.options.clockPolicy,
      });
    } catch {
      // The qualifier rejects malformed or privacy-leaking observation records.
      this.rejectBatch('malformed-batch');
      return;
    }
    if (result.status === 'unaligned') {
      this.unalignedCount++;
      return;
    }
    if (result.status === 'unavailable') {
      this.unavailableCount++;
      return;
    }
    if (result.status === 'qualified' && result.snapshot !== null) {
      this.qualifiedCount++;
      await this.commitQualified(ctx, result.snapshot, window, envelope.value);
      return;
    }
    // 'qualified' without a snapshot would violate the qualification contract.
    this.unavailableCount++;
  }

  private async commitQualified(
    ctx: MeasurementAccountContext,
    snapshot: ActivitySnapshot,
    window: TimelineWindow,
    batch: CapturedEvidenceBatch,
  ): Promise<void> {
    const { sequence: batchSequence, replacesFromMonoMs } = batch;
    const gen = this.generation;
    const epoch = this.captureEpoch;
    if (!this.isGenerationCurrent(gen, ctx)) {
      this.dropStale();
      return;
    }
    let committed: PortResult<{ committedCount: number }>;
    try {
      committed = await this.deps.persistence.commitSnapshots(ctx, {
        window, snapshots: [snapshot], producerSequence: batchSequence,
        ...(replacesFromMonoMs === undefined ? {} : { replacesFromMonoMs }),
      });
    } catch {
      committed = { ok: false, reason: 'storage-busy' };
    }
    if (!this.isGenerationCurrent(gen, ctx)) {
      this.dropStale();
      return;
    }
    if (!committed.ok || committed.value.committedCount !== 1) {
      if (!this.deps.capture.acknowledgeEvidence && epoch === this.captureEpoch) {
        this.retryBatch = batch;
      }
      this.rejectBatch('persistence-failed');
      this.reportDegradation(mapPersistenceFailure(committed.ok ? 'empty-commit' : committed.reason));
      return;
    }
    this.lastSequence = batchSequence;
    this.revisionCounter++;
    this.pendingAck = batchSequence;
    this.committedSnapshotCount += committed.value.committedCount;
    this.lastCommitMonoMs = this.deps.scheduler.now();
    this.pendingSnapshots.push(snapshot);
    this.scheduleSyncFlush();
    await this.acknowledgeCommitted(gen, ctx, batchSequence);
  }

  private async acknowledgeCommitted(gen: number, ctx: MeasurementAccountContext, sequence: number): Promise<void> {
    if (!this.isGenerationCurrent(gen, ctx)) return;
    try {
      await this.deps.capture.acknowledgeEvidence?.(ctx, sequence);
      if (this.isGenerationCurrent(gen, ctx)) this.pendingAck = null;
    } catch {
      this.log('runtime-capture-ack-error');
    }
  }

  // ------------------------------------------------------------ sync skeleton

  private scheduleSyncFlush(): void {
    if (this.syncHandle !== null) return; // coalesce repeated requests
    if (this.transportStatus !== 'connected' || this.syncUnavailable) {
      return;
    }
    if (this.syncInFlight) return;
    const delay =
      this.consecutiveSyncFailures > 0
        ? backoffDelayMs(this.consecutiveSyncFailures, this.syncBackoffBaseMs, this.syncBackoffMaxMs)
        : 0;
    this.syncHandle = this.deps.scheduler.setTimeout(() => {
      this.syncHandle = null;
      void this.flushPendingSync();
    }, delay);
  }

  private async flushPendingSync(): Promise<void> {
    const gen = this.generation;
    const ctx = this.context;
    if (!ctx || !this.isGenerationCurrent(gen, ctx)) {
      this.dropStale();
      return;
    }
    if (this.syncInFlight || this.pendingSnapshots.length === 0) return;
    if (this.transportStatus !== 'connected' || this.syncUnavailable) return;
    this.syncInFlight = true;
    const outstanding = this.pendingSnapshots.slice();
    let retry = false;
    try {
      const result = await this.deps.transport.publish(ctx, outstanding);
      if (!this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      if (result.ok) {
        this.pendingSnapshots.splice(0, outstanding.length);
        this.lastSuccessMonoMs = this.deps.scheduler.now();
        this.consecutiveSyncFailures = 0;
        this.log('runtime-sync-succeeded');
      } else {
        this.consecutiveSyncFailures++;
        const retryable = result.retryable !== false;
        if (!retryable || this.consecutiveSyncFailures >= this.maxSyncConsecutiveFailures) {
          this.syncUnavailable = true;
          this.log(`runtime-sync-unavailable:${result.reason}`);
        } else {
          this.log(`runtime-sync-failed:${result.reason}`);
          retry = true;
        }
      }
    } catch {
      if (!this.isGenerationCurrent(gen, ctx)) {
        this.dropStale();
        return;
      }
      this.consecutiveSyncFailures++;
      this.log('runtime-sync-error');
      if (this.consecutiveSyncFailures >= this.maxSyncConsecutiveFailures) {
        this.syncUnavailable = true;
      } else {
        retry = true;
      }
    } finally {
      if (gen === this.generation) this.syncInFlight = false;
    }
    // Scheduled only after the in-flight flag clears, so the retry timer is
    // never swallowed by the single-flight guard.
    if (retry || this.pendingSnapshots.length > 0) {
      this.scheduleSyncFlush();
    }
  }

  // ------------------------------------------------------------------- health

  private computeSyncStatus(): SyncStatusState {
    if (this.syncUnavailable) return 'unavailable';
    if (this.syncInFlight) return 'syncing';
    if (this.pendingSnapshots.length > 0) {
      if (this.transportStatus !== 'connected') return 'backoff';
      return this.syncHandle !== null ? 'backoff' : 'pending';
    }
    return 'idle';
  }

  /** Point-in-time diagnostics. Never contains raw activity content or UIDs. */
  getHealth(): RuntimeHealthReport {
    const ctx = this.context;
    let permission: CapturePermissionState = 'unavailable';
    let captureHealth: CaptureHealthReport = {
      state: 'not-started',
      unknownCoverageMs: 0,
      lastEvidenceMonoMs: null,
    };
    try {
      permission = this.deps.capture.permissionState();
      captureHealth = this.deps.capture.health();
    } catch {
      // Port unavailable: report honestly as unavailable/not-started.
    }
    if (!this.captureStarted && captureHealth.state === 'healthy') {
      captureHealth = { ...captureHealth, state: 'not-started' };
    }
    let era: ClockEraSnapshot = {
      active: false,
      clockId: null,
      startedMonoMs: null,
      lastMonoMs: null,
      lastWallMs: null,
      hasVerifiedAnchor: false,
      invalidationReason: null,
    };
    let calibration: CalibrationStatus = { status: 'invalid-era', remainingMs: null };
    try {
      era = this.deps.clock.eraSnapshot();
      if (era.active) {
        calibration = this.deps.clock.calibrationStatus(this.deps.scheduler.now());
      }
    } catch {
      // Port unavailable: report the inactive defaults above.
    }
    const calibrationState: CalibrationHealthState =
      !era.active || !era.hasVerifiedAnchor ? 'none' : calibration.status;

    const byReason: Record<string, number> = {};
    for (const [reason, count] of this.rejectedByReason) {
      byReason[reason] = count;
    }

    return {
      state: this.state,
      stateReason: this.reason,
      account: {
        active: ctx !== null && ctx.isCurrent(),
        enrollmentGeneration: ctx ? ctx.enrollmentGeneration : null,
      },
      capture: {
        permission,
        health: captureHealth.state,
        lastEvidenceMonoMs: captureHealth.lastEvidenceMonoMs,
      },
      clock: {
        eraActive: era.active,
        calibration: calibrationState,
        calibrationRemainingMs: calibration.remainingMs,
      },
      persistence: {
        lastCommitMonoMs: this.lastCommitMonoMs,
        committedSnapshotCount: this.committedSnapshotCount,
        rejectedBatchCount: this.rejectedBatchCount,
      },
      sync: {
        status: this.computeSyncStatus(),
        pendingCount: this.pendingSnapshots.length,
        lastSuccessMonoMs: this.lastSuccessMonoMs,
        consecutiveFailures: this.consecutiveSyncFailures,
      },
      qualification: {
        qualifiedBatchCount: this.qualifiedCount,
        unalignedBatchCount: this.unalignedCount,
        unavailableBatchCount: this.unavailableCount,
      },
      rejectedEvidence: {
        total: this.rejectedBatchCount,
        byReason,
      },
      unknownCoverageMs: captureHealth.unknownCoverageMs,
      recovery: {
        status: this.recoveryStatus,
        attempts: this.recoveryAttempts,
        staleCallbacksDropped: this.staleCallbacksDropped,
      },
    };
  }
}

/** Convenience factory mirroring the constructor signature. */
export function createMeasurementRuntime(
  deps: MeasurementRuntimeDependencies,
  options: MeasurementRuntimeOptions,
): MeasurementRuntime {
  return new MeasurementRuntime(deps, options);
}

/** Exposed for cross-repo contract verification. */
export const RUNTIME_CONTRACT = {
  transitions: RUNTIME_TRANSITIONS,
} as const;