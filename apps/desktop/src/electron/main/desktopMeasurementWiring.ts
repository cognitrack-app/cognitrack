/**
 * Desktop measurement runtime wiring (Phase 5C.2).
 *
 * Assembles the Phase 5C.1 MeasurementRuntime with the desktop capture
 * adapter, the Phase 5B.2A clock port, and injected persistence/transport
 * ports. The replay and pairing engines need explicit runtime adapters.
 * Production activation is gated. The caller owns consent and startup.
 */
import { createHash } from 'node:crypto';
import {
  ClockEraTracker,
  createMeasurementRuntime,
  type ClockPolicy,
  type MeasurementAccountContext,
  type MeasurementRuntime,
  type PersistencePort,
  type RuntimeState,
  type SchedulerPort,
  type StateReason,
  type TransportPort,
} from '@cognitrack/shared';
import {
  DesktopMeasurementCaptureAdapter,
  type DesktopCaptureAdapterConfig,
} from './desktopCaptureIntegration';
import { createRuntimeClockPort } from './runtimeClockPort';
import type { DesktopPlatform } from './desktopCaptureProvenance';
import type { ActiveWindowTracker, TrackerPollObservation } from './activeWindowTracker';
import type { BrowserNotificationLike } from './pollTransitionDiagnostics';

/** Desktop lifecycle events forwarded to both the capture adapter and runtime. */
export type DesktopMeasurementLifecycleEvent =
  | 'screen-lock'
  | 'screen-unlock'
  | 'system-sleep'
  | 'system-resume'
  | 'permission-lost'
  | 'clock-discontinuity'
  | 'device-shutdown';

export interface DesktopMeasurementWiringConfig {
  platform: DesktopPlatform;
  /** Builds the verified account context for the current lease, or null. */
  accountContext: () => MeasurementAccountContext | null;
  clockPolicy: ClockPolicy;
  persistence: PersistencePort;
  transport: TransportPort;
  scheduler: SchedulerPort;
  /** Time-authority adapter for calibration evidence (Phase 5C.4). */
  requestEvidence: () => Promise<unknown | null>;
  ownerIsCurrent: () => boolean;
  hasCapturePermission: () => boolean;
  monotonicNow: () => number;
  wallNow: () => number;
  nextClockId: () => string;
  /** Enrollment generation for this session; device pairing owns lifecycle (5C.6). */
  enrollmentGeneration?: number;
  captureConfig?: Partial<
    Pick<
      DesktopCaptureAdapterConfig,
      | 'pollIntervalMs'
      | 'maxSampleGapMs'
      | 'maxWallJumpMs'
      | 'maxPollLatencyMs'
      | 'idleThresholdSeconds'
    >
  >;
  /** Evidence drain cadence for the runtime (default 5000 ms). */
  drainIntervalMs?: number;
  onStateChange?: (state: RuntimeState, reason: StateReason | null) => void;
  log?: (message: string) => void;
}

/** Stable account scope key matching the platform storage-hash convention. */
export function desktopScopeKey(uid: string, deviceId: string): string {
  return createHash('sha256').update(JSON.stringify([uid, deviceId])).digest('hex');
}

export interface DesktopMeasurementWiring {
  runtime: MeasurementRuntime;
  adapter: DesktopMeasurementCaptureAdapter;
  /** Shared Phase 5B.2A era tracker (diagnostics and calibration adapters). */
  clockEraTracker: ClockEraTracker;
  start(): Promise<void>;
  stop(reason: 'shutdown' | 'logout' | 'account-switch' | 'feature-disabled' | 'error'): Promise<void>;
  attachTracker(tracker: ActiveWindowTracker): void;
  handleTrackerPoll(observation: TrackerPollObservation): void;
  handleBrowserSignal(
    notification: BrowserNotificationLike,
    receivedMonoMs: number,
    latencyBoundMs: number,
  ): void;
  handleLifecycle(event: DesktopMeasurementLifecycleEvent): void;
  health(): ReturnType<MeasurementRuntime['getHealth']>;
  drainTransitionEvents(): ReturnType<DesktopMeasurementCaptureAdapter['drainTransitionEvents']>;
}

const DEFAULT_CAPTURE_CONFIG = {
  pollIntervalMs: 5_000,
  maxSampleGapMs: 10_000,
  maxWallJumpMs: 60_000,
  maxPollLatencyMs: 2_000,
  idleThresholdSeconds: 60,
};

export function createDesktopMeasurementWiring(
  config: DesktopMeasurementWiringConfig,
): DesktopMeasurementWiring {
  const clockEraTracker = new ClockEraTracker();
  const clockPort = createRuntimeClockPort({
    clockEraTracker,
    policy: config.clockPolicy,
    nextClockId: config.nextClockId,
    requestEvidence: config.requestEvidence,
    maxWallJumpMs: config.captureConfig?.maxWallJumpMs ?? DEFAULT_CAPTURE_CONFIG.maxWallJumpMs,
  });
  const adapter = new DesktopMeasurementCaptureAdapter({
    platform: config.platform,
    pollIntervalMs: config.captureConfig?.pollIntervalMs ?? DEFAULT_CAPTURE_CONFIG.pollIntervalMs,
    maxSampleGapMs: config.captureConfig?.maxSampleGapMs ?? DEFAULT_CAPTURE_CONFIG.maxSampleGapMs,
    maxWallJumpMs: config.captureConfig?.maxWallJumpMs ?? DEFAULT_CAPTURE_CONFIG.maxWallJumpMs,
    maxPollLatencyMs:
      config.captureConfig?.maxPollLatencyMs ?? DEFAULT_CAPTURE_CONFIG.maxPollLatencyMs,
    idleThresholdSeconds:
      config.captureConfig?.idleThresholdSeconds ?? DEFAULT_CAPTURE_CONFIG.idleThresholdSeconds,
    ownerIsCurrent: config.ownerIsCurrent,
    hasCapturePermission: config.hasCapturePermission,
    clockEraTracker,
    nextClockId: config.nextClockId,
    monotonicNow: config.monotonicNow,
    wallNow: config.wallNow,
  });
  const runtime = createMeasurementRuntime(
    {
      capture: adapter,
      clock: clockPort,
      persistence: config.persistence,
      transport: config.transport,
      scheduler: config.scheduler,
      currentAccount: config.accountContext,
      onStateChange: config.onStateChange,
      log: config.log,
    },
    {
      clockPolicy: config.clockPolicy,
      ...(config.drainIntervalMs !== undefined ? { drainIntervalMs: config.drainIntervalMs } : {}),
    },
  );

  return {
    runtime,
    adapter,
    clockEraTracker,
    start: () => runtime.start(),
    stop: reason => runtime.stop(reason),
    attachTracker: tracker => tracker.setPollObserver(
      (observation, generation) => adapter.handleTrackerPoll(observation, generation),
      () => adapter.beginPoll(),
    ),
    handleTrackerPoll: observation => adapter.handleTrackerPoll(observation),
    handleBrowserSignal: (notification, receivedMonoMs, latencyBoundMs) =>
      adapter.handleBrowserSignal(notification, receivedMonoMs, latencyBoundMs),
    handleLifecycle: event => {
      switch (event) {
        case 'screen-lock':
        case 'screen-unlock':
        case 'system-sleep':
        case 'system-resume':
        case 'permission-lost':
        case 'device-shutdown':
          adapter.handleLifecycle(event);
          runtime.notifyLifecycle(event);
          break;
        case 'clock-discontinuity':
          // The recorder detects wall-clock jumps on the next poll; the
          // runtime suspends synchronized reporting immediately.
          runtime.notifyLifecycle('clock-discontinuity');
          break;
      }
    },
    health: () => runtime.getHealth(),
    drainTransitionEvents: () => adapter.drainTransitionEvents(),
  };
}

/**
 * Build a MeasurementAccountContext from a verified account lease. The scope
 * key follows the platform storage-hash convention (sha256 of [uid, deviceId])
 * and never contains a raw UID. Enrollment generation is a session constant
 * until device pairing (Phase 5C.6) owns the enrollment lifecycle.
 */
export function desktopAccountContext(params: {
  uid: string;
  deviceId: string;
  sessionToken: string;
  platform: DesktopPlatform;
  enrollmentGeneration?: number;
  isCurrent: () => boolean;
}): MeasurementAccountContext {
  return {
    scopeKey: desktopScopeKey(params.uid, params.deviceId),
    deviceId: params.deviceId,
    deviceType: 'desktop',
    platform: params.platform,
    enrollmentGeneration: params.enrollmentGeneration ?? 1,
    sessionToken: params.sessionToken,
    isCurrent: params.isCurrent,
  };
}