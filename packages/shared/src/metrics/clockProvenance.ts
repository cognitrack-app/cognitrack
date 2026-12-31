/**
 * Clock synchronization foundation (Phase 5B.2A).
 *
 * Separates monotonic elapsed time from wall-clock calendar identity, enforces
 * explicit clock-era invalidation, validates authenticated time-authority
 * evidence with declared accuracy bounds, and propagates every uncertainty
 * component into Phase 5A's alignMonotonicTimestamp().
 *
 * This module performs NO network I/O and embeds NO external time authority.
 */
import {
  alignMonotonicTimestamp,
  type ClockAnchor,
  type ClockPolicy,
} from './activityTimeline';

export const UTC_DAY_MS = 86_400_000;
const MAX_WINDOW_MS = 26 * 3_600_000;
const MAX_EPOCH_MS = 253_402_300_799_999;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type ClockEraInvalidationReason =
  | 'device-restart'
  | 'clock-discontinuity'
  | 'session-ended'
  | 'calibration-invalid'
  | 'account-changed'
  | 'suspend-resume';

export type VerifiedTimeAuthorityProtocol =
  | 'nts'
  | 'roughtime'
  | 'os-network-time'
  | 'attested-https';

export type TimeAuthorityProtocol = VerifiedTimeAuthorityProtocol | 'unverified';

const VERIFIED_PROTOCOLS: ReadonlySet<string> = new Set<VerifiedTimeAuthorityProtocol>([
  'nts',
  'roughtime',
  'os-network-time',
  'attested-https',
]);

/** Authenticated time-reference sample submitted by a future authority adapter.
 * A bare server timestamp (e.g. Firestore serverTimestamp) without a verified
 * accuracy bound MUST set accuracyBoundVerified=false or serverErrorMs=null. */
export interface TimeAuthorityEvidence {
  authorityId: string;
  protocol: TimeAuthorityProtocol;
  authenticated: boolean;
  accuracyBoundVerified: boolean;
  clockId: string;
  sentMonoMs: number;
  receivedMonoMs: number;
  serverEpochMs: number;
  serverErrorMs: number | null;
  resolutionMs: number;
}

export interface VerifiedTimeAnchor {
  readonly authorityId: string;
  readonly protocol: VerifiedTimeAuthorityProtocol;
  readonly anchor: Readonly<ClockAnchor & { serverErrorMs: number }>;
  readonly resolutionMs: number;
  readonly extraRoundingMs: number;
  readonly expiresAtMonoMs: number;
  readonly maxDriftPpm: number;
}

// In-memory proof of validation, not cryptographic proof of a time authority.
// The future trusted adapter must authenticate evidence before invoking verification.
const issuedAnchors = new WeakSet<VerifiedTimeAnchor>();

export type AnchorVerificationResult =
  | { accepted: true; verified: VerifiedTimeAnchor }
  | { accepted: false; reason: string };

export interface CalibrationStatus {
  status: 'valid' | 'recalibrate-soon' | 'expired' | 'invalid-era';
  remainingMs: number | null;
}

export interface UncertaintyComponents {
  rttHalfMs: number;
  serverErrorMs: number;
  driftMs: number;
  captureLatencyMs: number;
  roundingMs: number;
  samplingMs: number;
  peerClockMs?: number;
  totalMs: number;
}

export interface AlignedInterval {
  startEpochMs: number;
  endEpochMs: number;
  uncertaintyMs: number;
  components: UncertaintyComponents;
}

export interface UtcDayPartition {
  dayStartMs: number;
  dayEndMs: number;
  startMs: number;
  endMs: number;
  state: 'active' | 'inactive';
  touchesStartBoundary: boolean;
  touchesEndBoundary: boolean;
}

export interface ClockEraSnapshot {
  active: boolean;
  clockId: string | null;
  startedMonoMs: number | null;
  lastMonoMs: number | null;
  lastWallMs: number | null;
  hasVerifiedAnchor: boolean;
  invalidationReason: ClockEraInvalidationReason | null;
}

function isSafeInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validPolicy(policy: ClockPolicy): boolean {
  return (
    !!policy &&
    typeof policy === 'object' &&
    isSafeInt(policy.maxRoundTripMs, 0, MAX_WINDOW_MS) &&
    isSafeInt(policy.maxAgeMs, 0, MAX_WINDOW_MS) &&
    isSafeInt(policy.maxDriftPpm, 0, 1_000_000)
  );
}

const EVIDENCE_KEYS = [
  'authorityId',
  'protocol',
  'authenticated',
  'accuracyBoundVerified',
  'clockId',
  'sentMonoMs',
  'receivedMonoMs',
  'serverEpochMs',
  'serverErrorMs',
  'resolutionMs',
] as const;

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    Object.keys(obj).length === keys.length &&
    keys.every(k => Object.prototype.hasOwnProperty.call(obj, k))
  );
}

/** Verify an incoming time-authority sample before it can anchor a clock era.
 * Intentionally compares against monotonic bounds only — local wall clock may
 * legitimately be offset by seconds or hours relative to true UTC. */
export function verifyTimeAuthorityEvidence(
  evidence: unknown,
  activeClockId: string,
  policy: ClockPolicy,
): AnchorVerificationResult {
  if (!hasExactKeys(evidence, EVIDENCE_KEYS)) {
    return { accepted: false, reason: 'invalid-evidence-shape' };
  }
  if (!validPolicy(policy)) {
    return { accepted: false, reason: 'invalid-policy' };
  }
  if (!isId(evidence.authorityId)) {
    return { accepted: false, reason: 'invalid-authority-id' };
  }
  if (typeof evidence.protocol !== 'string' || !VERIFIED_PROTOCOLS.has(evidence.protocol)) {
    return { accepted: false, reason: 'protocol-unverified' };
  }
  if (evidence.authenticated !== true) {
    return { accepted: false, reason: 'authority-not-authenticated' };
  }
  if (evidence.accuracyBoundVerified !== true) {
    return { accepted: false, reason: 'accuracy-bound-unverified' };
  }
  if (!isId(evidence.clockId) || !isId(activeClockId) || evidence.clockId !== activeClockId) {
    return { accepted: false, reason: 'clock-era-mismatch' };
  }
  if (
    !isSafeInt(evidence.sentMonoMs, 0, MAX_SAFE_INT) ||
    !isSafeInt(evidence.receivedMonoMs, evidence.sentMonoMs, MAX_SAFE_INT)
  ) {
    return { accepted: false, reason: 'invalid-monotonic-bracket' };
  }
  if (!isSafeInt(evidence.serverEpochMs, 0, MAX_EPOCH_MS)) {
    return { accepted: false, reason: 'invalid-server-epoch' };
  }
  if (!isSafeInt(evidence.serverErrorMs, 0, MAX_WINDOW_MS)) {
    return { accepted: false, reason: 'unknown-server-error' };
  }
  if (!isSafeInt(evidence.resolutionMs, 0, MAX_WINDOW_MS)) {
    return { accepted: false, reason: 'invalid-resolution' };
  }
  const rtt = evidence.receivedMonoMs - evidence.sentMonoMs;
  if (rtt > policy.maxRoundTripMs) {
    return { accepted: false, reason: 'round-trip-exceeded' };
  }
  if (evidence.receivedMonoMs > MAX_SAFE_INT - policy.maxAgeMs) {
    return { accepted: false, reason: 'expiry-overflow' };
  }

  const anchor: ClockAnchor & { serverErrorMs: number } = {
    clockId: evidence.clockId,
    sentMonoMs: evidence.sentMonoMs,
    receivedMonoMs: evidence.receivedMonoMs,
    serverEpochMs: evidence.serverEpochMs,
    serverErrorMs: evidence.serverErrorMs,
  };
  const base = alignMonotonicTimestamp(anchor, activeClockId, evidence.receivedMonoMs, policy);
  if (!base) {
    return { accepted: false, reason: 'alignment-rejected' };
  }
  // alignMonotonicTimestamp already includes 1 ms for integer rounding; a coarse
  // timestamp (e.g. 1000 ms truncated HTTP Date) adds resolutionMs - 1 ms.
  const extraRoundingMs = evidence.resolutionMs > 1 ? evidence.resolutionMs - 1 : 0;
  if (!isSafeInt(base.uncertaintyMs + extraRoundingMs, 0, MAX_WINDOW_MS)) {
    return { accepted: false, reason: 'uncertainty-exceeded' };
  }

  const verified: VerifiedTimeAnchor = Object.freeze({
    authorityId: evidence.authorityId,
    protocol: evidence.protocol as VerifiedTimeAuthorityProtocol,
    anchor: Object.freeze(anchor),
    resolutionMs: evidence.resolutionMs,
    extraRoundingMs,
    expiresAtMonoMs: evidence.receivedMonoMs + policy.maxAgeMs,
    maxDriftPpm: policy.maxDriftPpm,
  });
  issuedAnchors.add(verified);
  return { accepted: true, verified };
}

/** Check anchor expiration and recalibration window for a monotonic timestamp. */
export function evaluateCalibrationStatus(
  verified: VerifiedTimeAnchor | null,
  activeClockId: string,
  atMonoMs: number,
  policy: ClockPolicy,
  recalibrateAtFraction = 0.75,
): CalibrationStatus {
  if (
    !verified ||
    !issuedAnchors.has(verified) ||
    !validPolicy(policy) ||
    !isId(activeClockId) ||
    verified.anchor.clockId !== activeClockId ||
    !isSafeInt(atMonoMs, verified.anchor.receivedMonoMs, MAX_SAFE_INT) ||
    typeof recalibrateAtFraction !== 'number' ||
    !Number.isFinite(recalibrateAtFraction) ||
    recalibrateAtFraction < 0 ||
    recalibrateAtFraction > 1
  ) {
    return { status: 'invalid-era', remainingMs: null };
  }
  const maxAgeMs = Math.min(policy.maxAgeMs, verified.expiresAtMonoMs - verified.anchor.receivedMonoMs);
  const elapsed = atMonoMs - verified.anchor.receivedMonoMs;
  if (elapsed > maxAgeMs) {
    return { status: 'expired', remainingMs: 0 };
  }
  const remainingMs = maxAgeMs - elapsed;
  const recalibrateAfterMs = Math.floor(maxAgeMs * recalibrateAtFraction);
  return {
    status: elapsed >= recalibrateAfterMs ? 'recalibrate-soon' : 'valid',
    remainingMs,
  };
}

/** Align a monotonic half-open interval [monoStartMs, monoEndMs) using Phase 5A's
 * alignMonotonicTimestamp() and propagate explicit uncertainty components. */
export function alignMonotonicInterval(
  verified: VerifiedTimeAnchor,
  activeClockId: string,
  monoStartMs: number,
  monoEndMs: number,
  policy: ClockPolicy,
  captureLatencyMs: number,
  samplingMs: number,
): AlignedInterval | null {
  if (
    !issuedAnchors.has(verified) ||
    !validPolicy(policy) ||
    !isSafeInt(monoStartMs, 0, MAX_SAFE_INT) ||
    !isSafeInt(monoEndMs, monoStartMs + 1, MAX_SAFE_INT) ||
    !isSafeInt(captureLatencyMs, 0, MAX_WINDOW_MS) ||
    !isSafeInt(samplingMs, 0, MAX_WINDOW_MS) ||
    !isSafeInt(verified.extraRoundingMs, 0, MAX_WINDOW_MS)
  ) {
    return null;
  }
  if (monoEndMs > verified.expiresAtMonoMs) return null;
  const effectivePolicy = { ...policy,
    maxDriftPpm: Math.max(policy.maxDriftPpm, verified.maxDriftPpm) };
  const startAligned = alignMonotonicTimestamp(verified.anchor, activeClockId, monoStartMs, effectivePolicy);
  const endAligned = alignMonotonicTimestamp(verified.anchor, activeClockId, monoEndMs, effectivePolicy);
  if (!startAligned || !endAligned || endAligned.epochMs <= startAligned.epochMs) {
    return null;
  }
  const rtt = verified.anchor.receivedMonoMs - verified.anchor.sentMonoMs;
  const rttHalfMs = Math.ceil(rtt / 2);
  const serverErrorMs = verified.anchor.serverErrorMs;
  const driftMs = Math.ceil(((monoEndMs - verified.anchor.sentMonoMs + 1) * effectivePolicy.maxDriftPpm) / 1_000_000);
  const roundingMs = 1 + verified.extraRoundingMs;
  const totalMs = endAligned.uncertaintyMs + verified.extraRoundingMs + captureLatencyMs + samplingMs;
  if (
    !isSafeInt(totalMs, 0, MAX_WINDOW_MS) ||
    rttHalfMs + serverErrorMs + driftMs + captureLatencyMs + roundingMs + samplingMs !== totalMs
  ) {
    return null;
  }
  return {
    startEpochMs: startAligned.epochMs,
    endEpochMs: endAligned.epochMs,
    uncertaintyMs: totalMs,
    components: {
      rttHalfMs,
      serverErrorMs,
      driftMs,
      captureLatencyMs,
      roundingMs,
      samplingMs,
      totalMs,
    },
  };
}

/** Partition an aligned span into fixed UTC calendar days (matching Phase 5B.1's
 * journal key) while flagging edges where clock uncertainty reaches adjacent days. */
export function partitionSpanByUtcDay(
  startMs: number,
  endMs: number,
  state: 'active' | 'inactive',
  clockUncertaintyMs: number,
): UtcDayPartition[] {
  if (
    !isSafeInt(startMs, 0, MAX_EPOCH_MS) ||
    !isSafeInt(endMs, startMs + 1, MAX_EPOCH_MS) ||
    endMs - startMs > MAX_WINDOW_MS ||
    (state !== 'active' && state !== 'inactive') ||
    !isSafeInt(clockUncertaintyMs, 0, MAX_WINDOW_MS)
  ) {
    throw new Error('Invalid UTC day partition input');
  }
  const parts: UtcDayPartition[] = [];
  let dayStart = Math.floor(startMs / UTC_DAY_MS) * UTC_DAY_MS;
  while (dayStart < endMs) {
    const dayEnd = dayStart + UTC_DAY_MS;
    if (dayEnd > MAX_EPOCH_MS) {
      throw new Error('UTC day partition exceeds maximum epoch');
    }
    const partStart = Math.max(startMs, dayStart);
    const partEnd = Math.min(endMs, dayEnd);
    parts.push({
      dayStartMs: dayStart,
      dayEndMs: dayEnd,
      startMs: partStart,
      endMs: partEnd,
      state,
      touchesStartBoundary: partStart - clockUncertaintyMs < dayStart,
      touchesEndBoundary: partEnd + clockUncertaintyMs > dayEnd,
    });
    dayStart = dayEnd;
  }
  return parts;
}

/** Deterministic clock-era state machine. Never mixes observations across reboots,
 * suspend/resume, wall-clock jumps, invalidated calibration, or account changes. */
export class ClockEraTracker {
  private clockId: string | null = null;
  private readonly usedClockIds = new Set<string>();
  private accountScope: string | null = null;
  private sessionToken: string | null = null;
  private startedMonoMs: number | null = null;
  private lastMonoMs: number | null = null;
  private lastWallMs: number | null = null;
  private verifiedAnchor: VerifiedTimeAnchor | null = null;
  private invalidationReason: ClockEraInvalidationReason | null = null;

  get active(): boolean {
    return this.clockId !== null;
  }

  get currentClockId(): string | null {
    return this.clockId;
  }

  get currentAnchor(): VerifiedTimeAnchor | null {
    return this.verifiedAnchor;
  }

  snapshot(): ClockEraSnapshot {
    return {
      active: this.clockId !== null,
      clockId: this.clockId,
      startedMonoMs: this.startedMonoMs,
      lastMonoMs: this.lastMonoMs,
      lastWallMs: this.lastWallMs,
      hasVerifiedAnchor: this.verifiedAnchor !== null,
      invalidationReason: this.invalidationReason,
    };
  }

  beginEra(
    clockId: string,
    monoMs: number,
    wallMs: number,
    accountScope: string,
    sessionToken: string,
  ): void {
    if (
      !isId(clockId) ||
      this.usedClockIds.has(clockId) ||
      !isSafeInt(monoMs, 0, MAX_SAFE_INT) ||
      !isSafeInt(wallMs, 0, MAX_EPOCH_MS) ||
      !accountScope ||
      !sessionToken
    ) {
      throw new Error('Invalid clock era initialization');
    }
    this.usedClockIds.add(clockId);
    this.clockId = clockId;
    this.accountScope = accountScope;
    this.sessionToken = sessionToken;
    this.startedMonoMs = monoMs;
    this.lastMonoMs = monoMs;
    this.lastWallMs = wallMs;
    this.verifiedAnchor = null;
    this.invalidationReason = null;
  }

  invalidate(reason: ClockEraInvalidationReason): void {
    this.clockId = null;
    this.accountScope = null;
    this.sessionToken = null;
    this.startedMonoMs = null;
    this.lastMonoMs = null;
    this.lastWallMs = null;
    this.verifiedAnchor = null;
    this.invalidationReason = reason;
  }

  invalidateCalibration(): void {
    this.invalidate('calibration-invalid');
  }

  /** Validate monotonic progression and detect local wall-clock discontinuities
   * without assuming local wall clock matches UTC. */
  observeSample(
    monoMs: number,
    wallMs: number,
    maxWallJumpMs: number,
    accountScope: string,
    sessionToken: string,
  ): { ok: true; clockId: string } | { ok: false; reason: ClockEraInvalidationReason } {
    if (this.clockId === null || this.lastMonoMs === null || this.lastWallMs === null) {
      return { ok: false, reason: this.invalidationReason ?? 'session-ended' };
    }
    if (accountScope !== this.accountScope) {
      this.invalidate('account-changed');
      return { ok: false, reason: 'account-changed' };
    }
    if (sessionToken !== this.sessionToken) {
      this.invalidate('session-ended');
      return { ok: false, reason: 'session-ended' };
    }
    if (
      !isSafeInt(monoMs, this.lastMonoMs, MAX_SAFE_INT) ||
      !isSafeInt(wallMs, 0, MAX_EPOCH_MS) ||
      !isSafeInt(maxWallJumpMs, 0, MAX_WINDOW_MS)
    ) {
      this.invalidate('clock-discontinuity');
      return { ok: false, reason: 'clock-discontinuity' };
    }
    const monoDelta = monoMs - this.lastMonoMs;
    const wallDelta = wallMs - this.lastWallMs;
    if (Math.abs(wallDelta - monoDelta) > maxWallJumpMs) {
      this.invalidate('clock-discontinuity');
      return { ok: false, reason: 'clock-discontinuity' };
    }
    this.lastMonoMs = monoMs;
    this.lastWallMs = wallMs;
    return { ok: true, clockId: this.clockId };
  }

  installAnchor(evidence: unknown, policy: ClockPolicy): AnchorVerificationResult {
    if (this.clockId === null || this.startedMonoMs === null) {
      return { accepted: false, reason: 'era-inactive' };
    }
    const result = verifyTimeAuthorityEvidence(evidence, this.clockId, policy);
    if (!result.accepted) return result;
    if (result.verified.anchor.sentMonoMs < this.startedMonoMs) {
      return { accepted: false, reason: 'anchor-predates-era' };
    }
    if (this.verifiedAnchor && result.verified.anchor.receivedMonoMs <= this.verifiedAnchor.anchor.receivedMonoMs) {
      return { accepted: false, reason: 'stale-anchor-response' };
    }
    this.verifiedAnchor = result.verified;
    return result;
  }

  calibrationStatus(
    atMonoMs: number,
    policy: ClockPolicy,
    recalibrateAtFraction = 0.75,
  ): CalibrationStatus {
    if (this.clockId === null) {
      return { status: 'invalid-era', remainingMs: null };
    }
    return evaluateCalibrationStatus(
      this.verifiedAnchor,
      this.clockId,
      atMonoMs,
      policy,
      recalibrateAtFraction,
    );
  }

  alignInterval(
    monoStartMs: number,
    monoEndMs: number,
    policy: ClockPolicy,
    captureLatencyMs: number,
    samplingMs: number,
  ): AlignedInterval | null {
    if (this.clockId === null || this.verifiedAnchor === null) return null;
    return alignMonotonicInterval(
      this.verifiedAnchor,
      this.clockId,
      monoStartMs,
      monoEndMs,
      policy,
      captureLatencyMs,
      samplingMs,
    );
  }
}
