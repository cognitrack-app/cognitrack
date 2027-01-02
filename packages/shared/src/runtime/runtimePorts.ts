/**
 * Injectable runtime ports (Phase 5C.1).
 *
 * The measurement runtime depends only on these interfaces, so capture
 * hardware, clock authorities, encrypted storage, peer transport, and the
 * scheduler can all be replaced by deterministic test adapters. Ports never
 * carry raw activity content: batches are the strict privacy-bounded
 * observation envelopes produced by the Phase 5B.2/5B.3A producers.
 *
 * Mirrored by `cognitrack-mobile/lib/core/runtime/runtime_ports.dart`.
 */
import type { ActivitySnapshot, ClockPolicy, TimelineWindow } from '../metrics/activityTimeline';
import type {
  AnchorVerificationResult,
  CalibrationStatus,
  ClockEraInvalidationReason,
  ClockEraSnapshot,
  VerifiedTimeAnchor,
} from '../metrics/clockProvenance';
import type { PlatformSource } from '../metrics/observationQualification';

export type { ClockPolicy };

/** Opaque scheduler timer handle (setInterval/setTimeout id in the host). */
export type SchedulerHandle = unknown;

export type CapturePermissionState = 'granted' | 'denied' | 'not-determined' | 'unavailable';

export type CaptureHealthState = 'healthy' | 'degraded' | 'unavailable' | 'not-started';

export type CaptureLifecycleEvent =
  | 'screen-lock'
  | 'screen-unlock'
  | 'system-sleep'
  | 'system-resume'
  | 'permission-lost'
  | 'clock-discontinuity'
  | 'device-shutdown';

export const CAPTURE_PERMISSION_STATES: readonly CapturePermissionState[] = [
  'granted',
  'denied',
  'not-determined',
  'unavailable',
] as const;

export const CAPTURE_HEALTH_STATES: readonly CaptureHealthState[] = [
  'healthy',
  'degraded',
  'unavailable',
  'not-started',
] as const;

export const CAPTURE_LIFECYCLE_EVENTS: readonly CaptureLifecycleEvent[] = [
  'screen-lock',
  'screen-unlock',
  'system-sleep',
  'system-resume',
  'permission-lost',
  'clock-discontinuity',
  'device-shutdown',
] as const;

/**
 * Verified account + enrollment + installation ownership for one runtime
 * session. `scopeKey` is the account-scoped storage hash (sha256 of
 * [uid, deviceId]) — never a raw UID. `sessionToken` is the revocable lease
 * token; once revoked or superseded, `isCurrent()` returns false and every
 * in-flight runtime operation bound to this context must be discarded.
 */
export interface MeasurementAccountContext {
  readonly scopeKey: string;
  readonly deviceId: string;
  readonly deviceType: 'phone' | 'desktop';
  readonly platform: PlatformSource;
  readonly enrollmentGeneration: number;
  readonly sessionToken: string;
  isCurrent(): boolean;
}

/**
 * Strict evidence batch envelope (Phase 5C.1 wire contract). Exact keys only;
 * no application names, window titles, URLs, UIDs, or screen content.
 * `observations` holds Phase 5B.2 RawActivityObservation records, validated
 * downstream by the shared qualification algorithm.
 */
export interface CapturedEvidenceBatch {
  accountScope: string;
  sessionToken: string;
  enrollmentGeneration: number;
  sequence: number;
  replacesFromMonoMs?: number;
  clockId: string | null;
  windowStartMonoMs: number;
  windowEndMonoMs: number;
  capturedAtMonoMs: number;
  observations: unknown[];
}

export const BATCH_ENVELOPE_FIELDS: readonly (keyof CapturedEvidenceBatch)[] = [
  'accountScope',
  'sessionToken',
  'enrollmentGeneration',
  'sequence',
  'clockId',
  'windowStartMonoMs',
  'windowEndMonoMs',
  'capturedAtMonoMs',
  'observations',
] as const;

export interface CaptureHealthReport {
  state: CaptureHealthState;
  /** Accumulated duration of coverage the capture layer could not observe. */
  unknownCoverageMs: number;
  /** Monotonic timestamp of the last evidence batch produced, if any. */
  lastEvidenceMonoMs: number | null;
}

export interface CapturePort {
  readonly deviceType: 'phone' | 'desktop';
  readonly platform: PlatformSource;
  permissionState(): CapturePermissionState;
  /** Begin durable collection bound to this account context. */
  start(context: MeasurementAccountContext): void;
  /** Stop collection; buffered un-drained evidence follows producer policy. */
  stop(reason: string): void;
  /** Retrieve the next outstanding batch for this context, or null. */
  drainEvidence(context: MeasurementAccountContext): Promise<CapturedEvidenceBatch | null>;
  health(): CaptureHealthReport;
  /**
   * Optional durable-acknowledgement hook (Phase 5C.3). The runtime calls
   * this after a batch's snapshots are durably committed; producers may then
   * advance their acknowledgement checkpoint. Best effort: a failure leaves
   * the batch unacknowledged for a safe identical retry (durable commit-level
   * idempotency is owned by the Phase 5C.5 replay store).
   */
  acknowledgeEvidence?(context: MeasurementAccountContext, sequence: number): void | Promise<void>;
}

export interface BeginEraParams {
  scopeKey: string;
  sessionToken: string;
  monoMs: number;
  wallMs: number;
}

export interface ObserveSampleParams {
  monoMs: number;
  wallMs: number;
}

export type ObserveSampleResult =
  | { ok: true; clockId: string }
  | { ok: false; reason: ClockEraInvalidationReason };

export interface AlignedWindow {
  startEpochMs: number;
  endEpochMs: number;
  uncertaintyMs: number;
}

/**
 * Clock readiness and calibration port. Wraps the existing Phase 5B.2
 * clockProvenance algorithms (ClockEraTracker, verifyTimeAuthorityEvidence,
 * alignMonotonicInterval); the runtime performs no alignment math itself.
 * `requestCalibration()` contacts the injected time-authority adapter
 * (deterministic simulator in tests; production authority approval is a
 * separate decision).
 */
export interface ClockPort {
  eraSnapshot(): ClockEraSnapshot;
  currentAnchor(): VerifiedTimeAnchor | null;
  beginEra(params: BeginEraParams): void;
  installAnchor(evidence: unknown): AnchorVerificationResult;
  calibrationStatus(atMonoMs: number): CalibrationStatus;
  observeSample(params: ObserveSampleParams): ObserveSampleResult;
  /** Align a monotonic capture window to UTC epoch via the active anchor. */
  alignWindow(monoStartMs: number, monoEndMs: number): AlignedWindow | null;
  requestCalibration(): Promise<AnchorVerificationResult>;
  invalidateEra(reason: ClockEraInvalidationReason): void;
}

export interface CommitSnapshotsInput {
  /** Identity of the source delivery, independent of the day revision. */
  producerSequence: number;
  replacesFromMonoMs?: number;
  window: TimelineWindow;
  snapshots: ActivitySnapshot[];
}

export type PortResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Durable qualified-snapshot persistence. Implementations own transactional
 * commit + checkpoint ordering (Phase 5C.5); the runtime only calls open,
 * commitSnapshots, and close, and never acknowledges before a durable commit.
 */
export interface PersistencePort {
  open(context: MeasurementAccountContext): Promise<PortResult<null>>;
  commitSnapshots(
    context: MeasurementAccountContext,
    input: CommitSnapshotsInput,
  ): Promise<PortResult<{ committedCount: number }>>;
  close(): Promise<void>;
}

export type TransportStatus = 'connected' | 'disconnected' | 'unauthenticated';

/**
 * Authenticated peer transport for device-to-device synchronization
 * (Phase 5C.6 full scheduler/retry policy). Never carries cloud uploads and
 * never receives unencrypted interval timelines.
 */
export interface TransportPort {
  status(): TransportStatus;
  publish(
    context: MeasurementAccountContext,
    snapshots: ActivitySnapshot[],
  ): Promise<PortResult<null> & { retryable?: boolean }>;
}

/**
 * Deterministic time and timer source. The runtime never calls Date.now,
 * performance.now, or global timers directly, so lifecycle tests advance a
 * manual scheduler instead of waiting on real time.
 */
export interface SchedulerPort {
  /** Monotonic milliseconds. */
  now(): number;
  /** Wall-clock milliseconds (era tracking only; never metric math). */
  wallNow(): number;
  setInterval(callback: () => void, intervalMs: number): SchedulerHandle;
  clearInterval(handle: SchedulerHandle): void;
  setTimeout(callback: () => void, delayMs: number): SchedulerHandle;
  clearTimeout(handle: SchedulerHandle): void;
}

/** Runtime-level batch rejection vocabulary (bounded, privacy-safe tokens). */
export const REJECTION_REASONS: readonly string[] = [
  'malformed-batch',
  'account-mismatch',
  'session-token-mismatch',
  'enrollment-stale',
  'sequence-regression',
  'clock-era-mismatch',
  'persistence-failed',
] as const;

export const PORT_NAMES: readonly ('capture' | 'clock' | 'persistence' | 'transport' | 'scheduler')[] = [
  'capture',
  'clock',
  'persistence',
  'transport',
  'scheduler',
] as const;

export const PORT_OPERATIONS: Record<string, readonly string[]> = {
  capture: ['permissionState', 'start', 'stop', 'drainEvidence', 'health', 'acknowledgeEvidence'],
  clock: [
    'eraSnapshot',
    'currentAnchor',
    'beginEra',
    'installAnchor',
    'calibrationStatus',
    'observeSample',
    'alignWindow',
    'requestCalibration',
    'invalidateEra',
  ],
  persistence: ['open', 'commitSnapshots', 'close'],
  transport: ['status', 'publish'],
  scheduler: ['now', 'wallNow', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
} as const;