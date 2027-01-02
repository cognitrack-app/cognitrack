/**
 * Structured runtime health & diagnostics contract (Phase 5C.1, step 8C.1).
 *
 * Explains why a measurement is missing or unreliable without ever carrying
 * raw activity content or sensitive identifiers: no UIDs, no app names, no
 * window titles, no URLs. Account ownership is reported as a boolean plus the
 * enrollment generation only.
 *
 * Mirrored by `cognitrack-mobile/lib/core/runtime/runtime_health.dart`.
 */
import type { CapturePermissionState, CaptureHealthState } from './runtimePorts';
import type { RuntimeState, StateReason } from './runtimeState';

export type CalibrationHealthState =
  | 'valid'
  | 'recalibrate-soon'
  | 'expired'
  | 'invalid-era'
  | 'none';

export type SyncStatusState = 'idle' | 'pending' | 'syncing' | 'backoff' | 'unavailable';

export type RecoveryStatusState = 'idle' | 'in-progress' | 'failed';

export const CALIBRATION_HEALTH_STATES: readonly CalibrationHealthState[] = [
  'valid',
  'recalibrate-soon',
  'expired',
  'invalid-era',
  'none',
] as const;

export const SYNC_STATUS_STATES: readonly SyncStatusState[] = [
  'idle',
  'pending',
  'syncing',
  'backoff',
  'unavailable',
] as const;

export const RECOVERY_STATUS_STATES: readonly RecoveryStatusState[] = [
  'idle',
  'in-progress',
  'failed',
] as const;

export interface RuntimeHealthAccount {
  /** True only while a verified, unrevoked account context is bound. */
  active: boolean;
  enrollmentGeneration: number | null;
}

export interface RuntimeHealthCapture {
  permission: CapturePermissionState;
  health: CaptureHealthState;
  lastEvidenceMonoMs: number | null;
}

export interface RuntimeHealthClock {
  eraActive: boolean;
  calibration: CalibrationHealthState;
  calibrationRemainingMs: number | null;
}

export interface RuntimeHealthPersistence {
  lastCommitMonoMs: number | null;
  committedSnapshotCount: number;
  rejectedBatchCount: number;
}

export interface RuntimeHealthSync {
  status: SyncStatusState;
  pendingCount: number;
  lastSuccessMonoMs: number | null;
  consecutiveFailures: number;
}

export interface RuntimeHealthQualification {
  /** Batches whose observations qualified into persisted snapshots. */
  qualifiedBatchCount: number;
  /** Batches that could not be UTC-aligned (missing/expired anchor, era gap). */
  unalignedBatchCount: number;
  /** Batches that produced no usable evidence (unknown gaps, interactive-only, etc.). */
  unavailableBatchCount: number;
}

export interface RuntimeHealthRejections {
  total: number;
  /** Count per rejection reason token (bounded vocabulary). */
  byReason: Record<string, number>;
}

export interface RuntimeHealthRecovery {
  status: RecoveryStatusState;
  attempts: number;
  /** Async results discarded because their generation/account was retired. */
  staleCallbacksDropped: number;
}

export interface RuntimeHealthReport {
  state: RuntimeState;
  stateReason: StateReason | null;
  account: RuntimeHealthAccount;
  capture: RuntimeHealthCapture;
  clock: RuntimeHealthClock;
  persistence: RuntimeHealthPersistence;
  sync: RuntimeHealthSync;
  qualification: RuntimeHealthQualification;
  rejectedEvidence: RuntimeHealthRejections;
  unknownCoverageMs: number;
  recovery: RuntimeHealthRecovery;
}

export const HEALTH_TOP_LEVEL_FIELDS: readonly (keyof RuntimeHealthReport)[] = [
  'state',
  'stateReason',
  'account',
  'capture',
  'clock',
  'persistence',
  'sync',
  'qualification',
  'rejectedEvidence',
  'unknownCoverageMs',
  'recovery',
] as const;

export const HEALTH_SECTION_FIELDS: Record<string, readonly string[]> = {
  account: ['active', 'enrollmentGeneration'],
  capture: ['permission', 'health', 'lastEvidenceMonoMs'],
  clock: ['eraActive', 'calibration', 'calibrationRemainingMs'],
  persistence: ['lastCommitMonoMs', 'committedSnapshotCount', 'rejectedBatchCount'],
  sync: ['status', 'pendingCount', 'lastSuccessMonoMs', 'consecutiveFailures'],
  qualification: ['qualifiedBatchCount', 'unalignedBatchCount', 'unavailableBatchCount'],
  rejectedEvidence: ['total', 'byReason'],
  recovery: ['status', 'attempts', 'staleCallbacksDropped'],
} as const;