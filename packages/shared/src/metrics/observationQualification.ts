/**
 * Platform-agnostic observation validation and qualification (Phase 5B.2E).
 *
 * Converts raw monotonic-provenance observations from macOS, Windows, Android,
 * or capability-gated iOS into either a validated version 2 ActivitySnapshot
 * with conservative worst-case uncertainty, or an honest unaligned/unavailable
 * outcome. Never fabricates intervals, inactivity, or wall-clock alignment.
 */
import {
  parseActivitySnapshot,
  type ActivitySnapshot,
  type ActivitySpan,
  type ClockPolicy,
  type TimelineDevice,
  type TimelineWindow,
} from './activityTimeline';
import type { PeerClockSession } from './peerClock';
import {
  alignMonotonicInterval,
  type UncertaintyComponents,
  type VerifiedTimeAnchor,
} from './clockProvenance';

const MAX_WINDOW_MS = 26 * 3_600_000;
const MAX_EPOCH_MS = 253_402_300_799_999;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const MAX_OBSERVATIONS = 50_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const REASONS: ReadonlySet<string> = new Set([
  'unknown-gap',
  'unavailable',
  'no-evidence',
  'device-restart',
  'clock-discontinuity',
  'session-ended',
  'calibration-invalid',
  'account-changed',
  'suspend-resume',
  'permission-lost',
  'era-inactive',
  'pre-era-wall-only',
  'invalid-query-window',
  'wall-clock-jump',
  'late-event-rejected',
  'excluded-package',
  'state-mismatch-at-poll-end',
  'lock-screen',
  'suspend',
  'tracker-stopped',
  'account-retired',
  'suspended',
  'locked',
  'invalid-clock-sample',
  'poll-latency-exceeded',
  'locked-or-unknown-idle',
  'missing-foreground-observation',
  'baseline-sample',
  'sample-gap',
  'idle-to-active-unattributed',
  'ios-screen-time-unsupported',
  'ios-screen-time-denied',
  'ios-screen-time-not-determined',
  'ios-screen-time-unknown',
  'ios-aggregate-only-os-unsupported',
  'ios-data-access-entitlement-unverified',
  'ios-interval-ingestion-unverified',
  'aggregate-only-or-unentitled',
  'poll-era-mismatch',
  'contradictory-idle-state',
  'query-gap',
  'query-overlap-replay-required',
  'wall-mapping-unverified',
  'query-event-out-of-range',
  'poll-evidence-unverified',
  'duplicate-query',
  'android-timing-unverified',
  'screen-interactive',
  'interactive-not-user-activity',
  'live-state-blocked',
  'live-state-mismatch',
  'ambiguous-event-order',
  'replay-window-exceeded',
  'late-event-outside-overlap',
  'boot-count-changed',
  'timezone-changed',
  'service-interrupted',
  'service-timeout',
  'wall-clock-changed',
]);

export type PlatformSource = 'macos' | 'windows' | 'android' | 'ios';
export type ObservationKind =
  | 'foreground-active'
  | 'confirmed-inactive'
  | 'device-state-interactive'
  | 'unavailable'
  | 'unknown-gap';
export type EvidenceQuality =
  | 'monotonic-bracketed'
  | 'monotonic-mapped'
  | 'wall-only'
  | 'aggregate-only'
  | 'none';

/** Strictly privacy-bounded observation envelope. No app name, package name,
 * window title, URL, tab ID, screen pixel, or account UID may appear here. */
export interface RawActivityObservation {
  source: PlatformSource;
  kind: ObservationKind;
  evidenceQuality: EvidenceQuality;
  clockId: string | null;
  monoStartMs: number | null;
  monoEndMs: number | null;
  captureLatencyMs: number;
  samplingUncertaintyMs: number;
  extraRoundingMs: number;
  reason: string | null;
}

export interface QualificationDiagnostics {
  acceptedObservationCount: number;
  unknownObservationCount: number;
  rejectedReasons: string[];
  boundaryClipped: boolean;
  maxUncertaintyMs: number | null;
  worstCaseUncertainty: UncertaintyComponents | null;
}

export interface QualificationResult {
  status: 'qualified' | 'unaligned' | 'unavailable';
  snapshot: ActivitySnapshot | null;
  diagnostics: QualificationDiagnostics;
}

export interface QualificationInput {
  device: TimelineDevice;
  window: TimelineWindow;
  revision: number;
  observations: unknown;
  anchor: VerifiedTimeAnchor | null;
  peerClock?: PeerClockSession;
  policy: ClockPolicy;
}

const OBS_KEYS = [
  'source',
  'kind',
  'evidenceQuality',
  'clockId',
  'monoStartMs',
  'monoEndMs',
  'captureLatencyMs',
  'samplingUncertaintyMs',
  'extraRoundingMs',
  'reason',
] as const;

const SOURCES: ReadonlySet<string> = new Set<PlatformSource>(['macos', 'windows', 'android', 'ios']);
const KINDS: ReadonlySet<string> = new Set<ObservationKind>([
  'foreground-active',
  'confirmed-inactive',
  'device-state-interactive',
  'unavailable',
  'unknown-gap',
]);
const QUALITIES: ReadonlySet<string> = new Set<EvidenceQuality>([
  'monotonic-bracketed',
  'monotonic-mapped',
  'wall-only',
  'aggregate-only',
  'none',
]);

function invalid(message: string): never {
  throw new Error('Invalid activity observation: ' + message);
}

function isSafeInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('expected record');
  const obj = value as Record<string, unknown>;
  if (
    Object.keys(obj).length !== keys.length ||
    keys.some(k => !Object.prototype.hasOwnProperty.call(obj, k))
  ) {
    return invalid('unexpected or missing fields');
  }
  return obj;
}

function parseDevice(value: unknown): TimelineDevice {
  const x = exactObject(value, ['deviceId', 'deviceType']);
  if (
    typeof x.deviceId !== 'string' ||
    !ID_PATTERN.test(x.deviceId) ||
    (x.deviceType !== 'phone' && x.deviceType !== 'desktop')
  ) {
    return invalid('device identity');
  }
  return { deviceId: x.deviceId, deviceType: x.deviceType };
}

function parseWindow(value: unknown): TimelineWindow {
  const x = exactObject(value, ['startMs', 'endMs']);
  if (
    !isSafeInt(x.startMs, 0, MAX_EPOCH_MS) ||
    !isSafeInt(x.endMs, 0, MAX_EPOCH_MS) ||
    x.endMs <= x.startMs ||
    x.endMs - x.startMs > MAX_WINDOW_MS
  ) {
    return invalid('window');
  }
  return { startMs: x.startMs, endMs: x.endMs };
}

function parseObservation(value: unknown, deviceType: 'phone' | 'desktop'): RawActivityObservation {
  const x = exactObject(value, OBS_KEYS);
  if (typeof x.source !== 'string' || !SOURCES.has(x.source)) return invalid('source');
  const source = x.source as PlatformSource;
  const expectedType = source === 'android' || source === 'ios' ? 'phone' : 'desktop';
  if (expectedType !== deviceType) return invalid('source does not match device class');
  if (typeof x.kind !== 'string' || !KINDS.has(x.kind)) return invalid('kind');
  if (typeof x.evidenceQuality !== 'string' || !QUALITIES.has(x.evidenceQuality)) {
    return invalid('evidenceQuality');
  }
  if (x.clockId !== null && (typeof x.clockId !== 'string' || !ID_PATTERN.test(x.clockId))) {
    return invalid('clockId');
  }
  if (x.monoStartMs !== null && !isSafeInt(x.monoStartMs, 0, MAX_SAFE_INT)) {
    return invalid('monoStartMs');
  }
  if (x.monoEndMs !== null && !isSafeInt(x.monoEndMs, 0, MAX_SAFE_INT)) {
    return invalid('monoEndMs');
  }
  if (
    typeof x.monoStartMs === 'number' &&
    typeof x.monoEndMs === 'number' &&
    x.monoEndMs < x.monoStartMs
  ) {
    return invalid('reversed monotonic bracket');
  }
  if (
    !isSafeInt(x.captureLatencyMs, 0, MAX_WINDOW_MS) ||
    !isSafeInt(x.samplingUncertaintyMs, 0, MAX_WINDOW_MS) ||
    !isSafeInt(x.extraRoundingMs, 0, MAX_WINDOW_MS)
  ) {
    return invalid('uncertainty bound');
  }
  if (x.reason !== null && (typeof x.reason !== 'string' || !REASONS.has(x.reason))) {
    return invalid('reason');
  }
  return {
    source,
    kind: x.kind as ObservationKind,
    evidenceQuality: x.evidenceQuality as EvidenceQuality,
    clockId: x.clockId as string | null,
    monoStartMs: x.monoStartMs as number | null,
    monoEndMs: x.monoEndMs as number | null,
    captureLatencyMs: x.captureLatencyMs,
    samplingUncertaintyMs: x.samplingUncertaintyMs,
    extraRoundingMs: x.extraRoundingMs,
    reason: x.reason as string | null,
  };
}

/** Validate, align, and normalize raw platform observations into a single
 * version 2 snapshot (or an honest unaligned/unavailable outcome). */
export function qualifyObservations(input: QualificationInput): QualificationResult {
  const device = parseDevice(input.device);
  const window = parseWindow(input.window);
  if (!isSafeInt(input.revision, 1, MAX_SAFE_INT)) return invalid('revision');
  if (!Array.isArray(input.observations) || input.observations.length > MAX_OBSERVATIONS) {
    return invalid('observations limit');
  }

  const reasons = new Set<string>();
  let acceptedObservationCount = 0;
  let unknownObservationCount = 0;
  let unalignedEncountered = false;
  let boundaryClipped = false;
  let maxUncertaintyMs: number | null = null;
  let worstCaseUncertainty: UncertaintyComponents | null = null;
  const rawSpans: ActivitySpan[] = [];

  for (const item of input.observations) {
    const obs = parseObservation(item, device.deviceType);
    if (obs.source === 'ios') {
      unknownObservationCount++;
      reasons.add('ios-aggregate-only-unavailable');
      continue;
    }
    if (obs.kind === 'device-state-interactive') {
      unknownObservationCount++;
      reasons.add('interactive-not-user-activity');
      continue;
    }
    if (obs.source === 'android' && obs.evidenceQuality === 'monotonic-mapped') {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add('android-timing-unverified');
      continue;
    }
    if (obs.kind === 'unknown-gap' || obs.kind === 'unavailable') {
      unknownObservationCount++;
      reasons.add(obs.reason ?? obs.kind);
      continue;
    }
    if (obs.evidenceQuality === 'wall-only') {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add('wall-only-unaligned');
      continue;
    }
    if (obs.evidenceQuality === 'aggregate-only') {
      unknownObservationCount++;
      reasons.add('aggregate-only-unavailable');
      continue;
    }
    if (obs.evidenceQuality === 'none') {
      unknownObservationCount++;
      reasons.add(obs.reason ?? 'no-evidence');
      continue;
    }
    // The remaining active/inactive intervals require affirmative evidence.
    // Diagnostic reasons describe a gap, invalid state or missing evidence.
    if (obs.reason !== null) {
      unknownObservationCount++;
      reasons.add(obs.reason);
      continue;
    }
    if (
      obs.clockId === null ||
      obs.monoStartMs === null ||
      obs.monoEndMs === null ||
      obs.monoEndMs <= obs.monoStartMs
    ) {
      unknownObservationCount++;
      reasons.add('missing-monotonic-bracket');
      continue;
    }

    if (!input.anchor) {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add('no-verified-time-anchor');
      continue;
    }
    if (!input.peerClock && obs.clockId !== input.anchor.anchor.clockId) {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add('clock-era-mismatch');
      continue;
    }
    if (!input.peerClock && obs.monoStartMs < input.anchor.anchor.receivedMonoMs) {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add('observation-predates-anchor');
      continue;
    }

    const aligned = input.peerClock
      ? input.peerClock.align(
          device.deviceId, obs.clockId, obs.monoStartMs, obs.monoEndMs, input.anchor,
          input.policy, obs.captureLatencyMs, obs.samplingUncertaintyMs, obs.extraRoundingMs,
        )
      : alignMonotonicInterval(
          input.anchor, input.anchor.anchor.clockId, obs.monoStartMs, obs.monoEndMs,
          input.policy, obs.captureLatencyMs, obs.samplingUncertaintyMs,
        );
    if (!aligned) {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add(input.peerClock ? 'peer-clock-unaligned' : 'anchor-expired-or-out-of-range');
      continue;
    }

    const totalUncertainty = aligned.uncertaintyMs + obs.extraRoundingMs;
    if (!isSafeInt(totalUncertainty, 0, MAX_WINDOW_MS)) {
      unknownObservationCount++;
      unalignedEncountered = true;
      reasons.add('uncertainty-out-of-bounds');
      continue;
    }

    if (aligned.endEpochMs + totalUncertainty <= window.startMs || aligned.startEpochMs - totalUncertainty >= window.endMs) {
      reasons.add('outside-window');
      continue;
    }
    // Preserve original endpoints; the aggregator projects each span then clips.
    const startMs = aligned.startEpochMs;
    const endMs = aligned.endEpochMs;
    if (
      aligned.startEpochMs < window.startMs ||
      aligned.endEpochMs > window.endMs ||
      startMs - totalUncertainty < window.startMs ||
      endMs + totalUncertainty > window.endMs
    ) {
      boundaryClipped = true;
    }

    const components: UncertaintyComponents = {
      ...aligned.components,
      roundingMs: aligned.components.roundingMs + obs.extraRoundingMs,
      totalMs: totalUncertainty,
    };
    rawSpans.push({
      startMs,
      endMs,
      state: obs.kind === 'foreground-active' ? 'active' : 'inactive',
    });
    acceptedObservationCount++;
    if (maxUncertaintyMs === null || totalUncertainty > maxUncertaintyMs) {
      maxUncertaintyMs = totalUncertainty;
      worstCaseUncertainty = components;
    }
  }

  // Check conflicting nominal state claims without coalescing any brackets.
  rawSpans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  let activeEnd = -1, inactiveEnd = -1;
  for (const span of rawSpans) {
    if (span.startMs < (span.state === 'active' ? inactiveEnd : activeEnd)) {
      reasons.add('contradictory-spans');
      return {
        status: 'unavailable', snapshot: null,
        diagnostics: { acceptedObservationCount: 0,
          unknownObservationCount: unknownObservationCount + acceptedObservationCount,
          rejectedReasons: [...reasons].sort(), boundaryClipped,
          maxUncertaintyMs: null, worstCaseUncertainty: null },
      };
    }
    if (span.state === 'active') activeEnd = Math.max(activeEnd, span.endMs);
    else inactiveEnd = Math.max(inactiveEnd, span.endMs);
  }

  if (rawSpans.length === 0 || maxUncertaintyMs === null) {
    return {
      status: unalignedEncountered ? 'unaligned' : 'unavailable',
      snapshot: null,
      diagnostics: {
        acceptedObservationCount: 0,
        unknownObservationCount,
        rejectedReasons: [...reasons].sort(),
        boundaryClipped,
        maxUncertaintyMs: null,
        worstCaseUncertainty: null,
      },
    };
  }

  const snapshot = parseActivitySnapshot({
    version: 2,
    deviceId: device.deviceId,
    deviceType: device.deviceType,
    window,
    revision: input.revision,
    clockUncertaintyMs: maxUncertaintyMs,
    spans: rawSpans,
  });

  return {
    status: 'qualified',
    snapshot,
    diagnostics: {
      acceptedObservationCount,
      unknownObservationCount,
      rejectedReasons: [...reasons].sort(),
      boundaryClipped,
      maxUncertaintyMs,
      worstCaseUncertainty,
    },
  };
}
