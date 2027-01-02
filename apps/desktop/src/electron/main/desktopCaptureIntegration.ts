/**
 * Desktop measurement capture integration (Phase 5C.2).
 *
 * Connects the Phase 5B.2B DesktopCaptureProvenanceRecorder and the Phase 5C.2
 * PollTransitionDiagnostics to the Phase 5C.1 MeasurementRuntime through the shared
 * CapturePort contract. The adapter is fed by the existing foreground tracker's
 * poll observations (no second competing polling loop) and by delayed browser
 * notifications; it produces strict privacy-bounded evidence batches and never
 * exposes application names, window titles, URLs, or browser history.
 *
 * Account binding: every drained batch carries the active session's scope key,
 * lease token, and enrollment generation. Stopping (permission loss, account
 * retirement, shutdown) clears buffered evidence so a previous account can
 * never leak into the next session.
 */
import {
  ClockEraTracker,
  type CaptureHealthReport,
  type CapturePermissionState,
  type CaptureHealthState,
  type CapturedEvidenceBatch,
  type MeasurementAccountContext,
  type RawActivityObservation,
} from '@cognitrack/shared';
import {
  DesktopCaptureProvenanceRecorder,
  platformClockProfile,
  type DesktopPlatform,
} from './desktopCaptureProvenance';
import {
  PollTransitionDiagnostics,
  type BrowserNotificationLike,
  type LiveTransitionEvent,
} from './pollTransitionDiagnostics';
import type { TrackerPollObservation } from './activeWindowTracker';

export interface DesktopCaptureAdapterConfig {
  platform: DesktopPlatform;
  pollIntervalMs: number;
  maxSampleGapMs: number;
  maxWallJumpMs: number;
  maxPollLatencyMs: number;
  idleThresholdSeconds: number;
  /** Account lease liveness (revoked/switched → false). */
  ownerIsCurrent: () => boolean;
  /** macOS Accessibility trust; Windows does not require it (always true). */
  hasCapturePermission: () => boolean;
  /** Shared with the runtime ClockPort so era identity stays consistent. */
  clockEraTracker: ClockEraTracker;
  nextClockId: () => string;
  monotonicNow: () => number;
  wallNow: () => number;
}

export class DesktopMeasurementCaptureAdapter {
  private readonly config: DesktopCaptureAdapterConfig;
  private readonly recorder: DesktopCaptureProvenanceRecorder;
  private readonly transitions: PollTransitionDiagnostics;
  private buffer: RawActivityObservation[] = [];
  private bufferWindowStartMonoMs: number | null = null;
  private sequence = 0;
  private scopeKey: string | null = null;
  private sessionToken: string | null = null;
  private enrollmentGeneration = 0;
  private started = false;
  private unknownCoverageMs = 0;
  private lastEvidenceMonoMs: number | null = null;

  constructor(config: DesktopCaptureAdapterConfig) {
    this.config = config;
    this.recorder = new DesktopCaptureProvenanceRecorder({
      platform: config.platform,
      pollIntervalMs: config.pollIntervalMs,
      maxSampleGapMs: config.maxSampleGapMs,
      maxWallJumpMs: config.maxWallJumpMs,
      maxPollLatencyMs: config.maxPollLatencyMs,
      idleThresholdSeconds: config.idleThresholdSeconds,
      ownerIsCurrent: config.ownerIsCurrent,
      hasCapturePermission: config.hasCapturePermission,
      nextClockId: config.nextClockId,
      clockEraTracker: config.clockEraTracker,
    });
    this.transitions = new PollTransitionDiagnostics();
  }

  get deviceType(): 'desktop' {
    return 'desktop';
  }

  get platform(): DesktopPlatform {
    return this.config.platform;
  }

  get clockProfile() {
    return this.recorder.clockProfile;
  }

  permissionState(): CapturePermissionState {
    try {
      return this.config.hasCapturePermission() ? 'granted' : 'denied';
    } catch {
      return 'unavailable';
    }
  }

  /** Bind this in-memory buffer to one verified account context. */
  start(context: MeasurementAccountContext): void {
    if (context.deviceType !== 'desktop' || !context.isCurrent() || !this.config.ownerIsCurrent()) {
      throw new Error('Desktop capture adapter requires a desktop account context');
    }
    this.scopeKey = context.scopeKey;
    this.sessionToken = context.sessionToken;
    this.enrollmentGeneration = context.enrollmentGeneration;
    this.buffer = [];
    this.bufferWindowStartMonoMs = null;
    // Keep sequence numbers increasing across permission loss and re-grant.
    this.unknownCoverageMs = 0;
    this.lastEvidenceMonoMs = null;
    this.transitions.reset();
    this.recorder.start(
      this.config.monotonicNow(),
      this.config.wallNow(),
      context.scopeKey,
      context.sessionToken,
    );
    this.started = true;
  }

  /**
   * Stop collection and clear buffered evidence. Buffered un-drained
   * observations belong to the retired session; discarding them is the
   * privacy-correct choice (durable retention with acknowledgement arrives
   * with the Phase 5C.5 replay engine and 5C.3 producer contract).
   */
  stop(reason: string): void {
    if (!this.started) return;
    this.started = false;
    this.recorder.stop(reason === 'account-changed' ? 'account-changed' : 'session-ended');
    this.scopeKey = null;
    this.sessionToken = null;
    this.enrollmentGeneration = 0;
    this.buffer = [];
    this.bufferWindowStartMonoMs = null;
    this.transitions.reset();
  }

  beginPoll(): number {
    return this.recorder.beginPoll();
  }

  /** For synchronous sources only, the current generation is sufficient. */
  handleTrackerPoll(observation: TrackerPollObservation, captureGeneration = this.beginPoll()): void {
    if (!this.started || this.scopeKey === null || this.sessionToken === null) return;
    if (captureGeneration !== this.beginPoll()) return;
    if (!this.config.ownerIsCurrent()) {
      this.stop('account-changed');
      return;
    }
    if (this.permissionState() !== 'granted') {
      this.stop('permission-lost');
      return;
    }
    const observations = this.recorder.observePoll({
      ...observation,
      captureGeneration,
      idleSeconds: observation.idleSeconds ?? 0,
      accountScope: this.scopeKey,
      sessionToken: this.sessionToken,
    });
    this.collect(observations);
    this.transitions.observePollObservations(observations);
  }

  /**
   * Feed a delayed browser notification. [latencyBoundMs] is the delivery
   * latency bound (extension clock skew + transport); the event keeps the full
   * bound as uncertainty and never becomes confirmed device activity.
   */
  handleBrowserSignal(
    notification: BrowserNotificationLike,
    receivedMonoMs: number,
    latencyBoundMs: number,
  ): void {
    if (!this.started) return;
    this.transitions.observeBrowserSignal(notification, receivedMonoMs, latencyBoundMs);
  }

  /** Native/Electron lifecycle notifications. */
  handleLifecycle(event:
    | 'screen-lock'
    | 'screen-unlock'
    | 'system-sleep'
    | 'system-resume'
    | 'permission-lost'
    | 'device-shutdown',
  ): void {
    if (!this.started && event !== 'device-shutdown') return;
    let observations: RawActivityObservation[] = [];
    switch (event) {
      case 'screen-lock':
        observations = [this.recorder.onLock()];
        break;
      case 'screen-unlock':
        this.recorder.onUnlock();
        break;
      case 'system-sleep':
        observations = [this.recorder.onSuspend()];
        break;
      case 'system-resume':
        // Never relabel undrained pre-sleep observations with a new era.
        this.buffer = [];
        this.bufferWindowStartMonoMs = null;
        this.recorder.onResume(this.config.monotonicNow(), this.config.wallNow());
        break;
      case 'permission-lost':
        observations = [this.recorder.onPermissionLost()];
        break;
      case 'device-shutdown':
        observations = [this.recorder.onShutdown()];
        break;
    }
    if (observations.length > 0) {
      this.collect(observations);
      // Lifecycle gaps break transition continuity and are reported as gaps.
      this.transitions.observePollObservations(observations);
    }
  }

  /** Drain the next evidence batch for this context, or null when empty. */
  async drainEvidence(context: MeasurementAccountContext): Promise<CapturedEvidenceBatch | null> {
    if (
      !this.started ||
      this.scopeKey !== context.scopeKey ||
      this.sessionToken !== context.sessionToken ||
      this.enrollmentGeneration !== context.enrollmentGeneration ||
      !context.isCurrent() ||
      !this.config.ownerIsCurrent()
    ) {
      return null;
    }
    if (this.buffer.length === 0) return null;
    const capturedAtMonoMs = Math.ceil(this.config.monotonicNow());
    let windowStartMonoMs: number | null = this.bufferWindowStartMonoMs;
    let windowEndMonoMs: number | null = null;
    for (const observation of this.buffer) {
      if (
        observation.monoStartMs !== null &&
        (windowStartMonoMs === null || observation.monoStartMs < windowStartMonoMs)
      ) {
        windowStartMonoMs = observation.monoStartMs;
      }
      if (
        observation.monoEndMs !== null &&
        (windowEndMonoMs === null || observation.monoEndMs > windowEndMonoMs)
      ) {
        windowEndMonoMs = observation.monoEndMs;
      }
    }
    if (windowEndMonoMs === null) windowEndMonoMs = capturedAtMonoMs;
    if (windowStartMonoMs === null || windowStartMonoMs >= windowEndMonoMs) {
      windowStartMonoMs = Math.max(0, windowEndMonoMs - this.config.pollIntervalMs);
    }
    // The batch is produced no earlier than its last evidence bracket, even
    // when the producer clock runs ahead of the drain clock.
    const producedAtMonoMs = Math.max(capturedAtMonoMs, windowEndMonoMs);
    const batch: CapturedEvidenceBatch = {
      accountScope: this.scopeKey,
      sessionToken: this.sessionToken,
      enrollmentGeneration: this.enrollmentGeneration,
      sequence: ++this.sequence,
      clockId: this.config.clockEraTracker.currentClockId,
      windowStartMonoMs,
      windowEndMonoMs,
      capturedAtMonoMs: producedAtMonoMs,
      observations: this.buffer,
    };
    this.buffer = [];
    this.bufferWindowStartMonoMs = null;
    return batch;
  }

  /** Drain classified live-transition events (diagnostics channel). */
  drainTransitionEvents(): LiveTransitionEvent[] {
    return this.transitions.drainEvents();
  }

  get droppedTransitionEventCount(): number {
    return this.transitions.droppedEventCount;
  }

  health(): CaptureHealthReport {
    let state: CaptureHealthState;
    if (!this.started) {
      state = 'not-started';
    } else if (this.permissionState() !== 'granted') {
      state = 'unavailable';
    } else {
      state = 'healthy';
    }
    return {
      state,
      unknownCoverageMs: this.unknownCoverageMs,
      lastEvidenceMonoMs: this.lastEvidenceMonoMs,
    };
  }

  private collect(observations: RawActivityObservation[]): void {
    let bracketed = 0;
    for (const observation of observations) {
      // A stalled clock or storage adapter must not grow the buffer indefinitely.
      if (this.buffer.length >= 512) {
        this.buffer.shift();
        this.bufferWindowStartMonoMs = null;
        this.unknownCoverageMs += this.config.pollIntervalMs;
      }
      this.buffer.push(observation);
      if (this.bufferWindowStartMonoMs === null && observation.monoStartMs !== null) {
        this.bufferWindowStartMonoMs = observation.monoStartMs;
      }
      if (observation.monoStartMs !== null && observation.monoEndMs !== null) {
        bracketed++;
        if (
          this.lastEvidenceMonoMs === null ||
          observation.monoEndMs > this.lastEvidenceMonoMs
        ) {
          this.lastEvidenceMonoMs = observation.monoEndMs;
        }
      }
    }
    // A poll that produced no bracketed evidence is unknown coverage.
    if (bracketed === 0 && observations.length > 0) {
      this.unknownCoverageMs += this.config.pollIntervalMs;
    }
  }
}