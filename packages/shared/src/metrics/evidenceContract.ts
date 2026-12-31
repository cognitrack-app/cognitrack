/**
 * Cross-platform capture capability and evidence contract (Phase 5B.3A).
 *
 * Defines honest measurement tiers (qualified, estimated, unknown, unavailable)
 * and prevents any platform from claiming interval-level timeline fidelity or
 * live transition capture without the required clock source, background
 * execution policy, entitlement, and verification gates.
 *
 * Pure validation & classification — zero network I/O, zero PII.
 */
import type { PlatformSource } from './observationQualification';

export type MeasurementTier = 'qualified' | 'estimated' | 'unknown' | 'unavailable';
export type CaptureMode =
  | 'event-driven-live'
  | 'dual-source-monotonic'
  | 'legacy-wall-polling'
  | 'polling-bracketed'
  | 'deferred-history'
  | 'aggregate-only'
  | 'manual-only'
  | 'unavailable';
export type BackgroundExecutionMode =
  | 'continuous-agent'
  | 'fgs-special-use'
  | 'fgs-data-sync-limited'
  | 'deferred-workmanager'
  | 'os-sandboxed'
  | 'none';
export type ClockSourceKind =
  | 'mach-absolute-time'
  | 'query-performance-counter'
  | 'elapsed-realtime-nanos'
  | 'elapsed-realtime-ms'
  | 'wall-clock-only'
  | 'none';
export type AndroidFgsMode = 'special-use' | 'data-sync' | 'deferred-only';
export type IosAuthWireStatus =
  | 'unsupported'
  | 'notDetermined'
  | 'denied'
  | 'approved'
  | 'approvedWithDataAccess'
  | 'unknown';

export interface PlatformCapabilityReport {
  platform: PlatformSource;
  captureMode: CaptureMode;
  backgroundExecution: BackgroundExecutionMode;
  clockSource: ClockSourceKind;
  measurementTier: MeasurementTier;
  supportsLiveTransitions: boolean;
  supportsIntervalTimeline: boolean;
  supportsOverlapBounds: boolean;
  requiresEntitlementReview: boolean;
  playPolicyReviewRequired: boolean;
  reasons: string[];
}

const REPORT_KEYS = [
  'platform',
  'captureMode',
  'backgroundExecution',
  'clockSource',
  'measurementTier',
  'supportsLiveTransitions',
  'supportsIntervalTimeline',
  'supportsOverlapBounds',
  'requiresEntitlementReview',
  'playPolicyReviewRequired',
  'reasons',
] as const;

const PLATFORMS: ReadonlySet<string> = new Set<PlatformSource>(['macos', 'windows', 'android', 'ios']);
const CAPTURE_MODES: ReadonlySet<string> = new Set<CaptureMode>([
  'event-driven-live',
  'dual-source-monotonic',
  'legacy-wall-polling',
  'polling-bracketed',
  'deferred-history',
  'aggregate-only',
  'manual-only',
  'unavailable',
]);
const BG_MODES: ReadonlySet<string> = new Set<BackgroundExecutionMode>([
  'continuous-agent',
  'fgs-special-use',
  'fgs-data-sync-limited',
  'deferred-workmanager',
  'os-sandboxed',
  'none',
]);
const CLOCK_SOURCES: ReadonlySet<string> = new Set<ClockSourceKind>([
  'mach-absolute-time',
  'query-performance-counter',
  'elapsed-realtime-nanos',
  'elapsed-realtime-ms',
  'wall-clock-only',
  'none',
]);
const TIERS: ReadonlySet<string> = new Set<MeasurementTier>([
  'qualified',
  'estimated',
  'unknown',
  'unavailable',
]);
const REASONS: ReadonlySet<string> = new Set([
  'usage-permission-missing',
  'fgs-not-running',
  'fgs-capture-disabled-no-backfill',
  'fgs-special-use-play-review-required',
  'android-boot-fgs-restricted',
  'android-fgs-datasynclimit-noncompliant',
  'android-capture-timing-unverified',
  'ios-screen-time-unsupported',
  'ios-screen-time-denied',
  'ios-screen-time-not-determined',
  'ios-screen-time-unknown',
  'ios-aggregate-only-os-unsupported',
  'ios-eu-entitlement-required',
  'ios-hardware-verification-pending',
  'ios-aggregate-overlap-pending',
  'desktop-permission-missing',
  'desktop-provenance-unverified',
  'demo-capture-disabled',
]);
const MAX_REASONS = 16;

function invalid(message: string): never {
  throw new Error('Invalid platform capability report: ' + message);
}

/** Strict decoder enforcing honesty invariants across all platforms. */
export function parsePlatformCapability(value: unknown): PlatformCapabilityReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalid('expected record');
  }
  const obj = value as Record<string, unknown>;
  if (
    Object.keys(obj).length !== REPORT_KEYS.length ||
    REPORT_KEYS.some(k => !Object.prototype.hasOwnProperty.call(obj, k))
  ) {
    return invalid('unexpected or missing fields');
  }
  if (typeof obj.platform !== 'string' || !PLATFORMS.has(obj.platform)) return invalid('platform');
  if (typeof obj.captureMode !== 'string' || !CAPTURE_MODES.has(obj.captureMode)) {
    return invalid('captureMode');
  }
  if (typeof obj.backgroundExecution !== 'string' || !BG_MODES.has(obj.backgroundExecution)) {
    return invalid('backgroundExecution');
  }
  if (typeof obj.clockSource !== 'string' || !CLOCK_SOURCES.has(obj.clockSource)) {
    return invalid('clockSource');
  }
  if (typeof obj.measurementTier !== 'string' || !TIERS.has(obj.measurementTier)) {
    return invalid('measurementTier');
  }
  for (const flag of [
    'supportsLiveTransitions',
    'supportsIntervalTimeline',
    'supportsOverlapBounds',
    'requiresEntitlementReview',
    'playPolicyReviewRequired',
  ] as const) {
    if (typeof obj[flag] !== 'boolean') return invalid(flag);
  }
  if (!Array.isArray(obj.reasons) || obj.reasons.length === 0 || obj.reasons.length > MAX_REASONS) {
    return invalid('reasons');
  }
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const r of obj.reasons) {
    if (typeof r !== 'string' || !REASONS.has(r)) return invalid('reason token');
    if (seen.has(r)) return invalid('duplicate reason');
    seen.add(r);
    reasons.push(r);
  }

  const report: PlatformCapabilityReport = {
    platform: obj.platform as PlatformSource,
    captureMode: obj.captureMode as CaptureMode,
    backgroundExecution: obj.backgroundExecution as BackgroundExecutionMode,
    clockSource: obj.clockSource as ClockSourceKind,
    measurementTier: obj.measurementTier as MeasurementTier,
    supportsLiveTransitions: obj.supportsLiveTransitions as boolean,
    supportsIntervalTimeline: obj.supportsIntervalTimeline as boolean,
    supportsOverlapBounds: obj.supportsOverlapBounds as boolean,
    requiresEntitlementReview: obj.requiresEntitlementReview as boolean,
    playPolicyReviewRequired: obj.playPolicyReviewRequired as boolean,
    reasons,
  };

  // Phase 5B.3A exposes only capability/health reports, never a proof of
  // qualified timeline evidence. A caller cannot turn on unsupported claims.
  const { platform, captureMode: mode, backgroundExecution: bg, clockSource: clock,
    measurementTier: tier, supportsLiveTransitions: live, supportsIntervalTimeline: timeline,
    supportsOverlapBounds: overlap, requiresEntitlementReview: entitlement, playPolicyReviewRequired: play } = report;
  if (live || timeline || overlap || tier === 'qualified') return invalid('interval capabilities remain gated');
  let valid = false;
  if (platform === 'android') {
    valid = !entitlement && (
      (mode === 'unavailable' && tier === 'unavailable' && clock === 'none' &&
        (bg === 'none' || (bg === 'fgs-data-sync-limited' && play))) ||
      (bg === 'fgs-special-use' && tier === 'estimated' && play && (
        (mode === 'legacy-wall-polling' && clock === 'wall-clock-only') ||
        (mode === 'dual-source-monotonic' && (clock === 'elapsed-realtime-nanos' || clock === 'elapsed-realtime-ms'))))
    );
  } else if (platform === 'ios') {
    valid = !play && bg === 'os-sandboxed' && tier === 'unavailable' && (
      ((mode === 'unavailable' || mode === 'manual-only') && clock === 'none') ||
      (mode === 'aggregate-only' && (clock === 'none' || clock === 'wall-clock-only'))
    );
  } else {
    valid = !play && !entitlement && bg === 'continuous-agent' &&
      clock === (platform === 'macos' ? 'mach-absolute-time' : 'query-performance-counter') && (
        (mode === 'unavailable' && tier === 'unavailable') ||
        ((mode === 'event-driven-live' || mode === 'polling-bracketed') && tier === 'unknown')
      );
  }
  if (!valid) return invalid('inconsistent platform capabilities');
  const exactly = (...expected: string[]) =>
    reasons.length === expected.length && expected.every(r => seen.has(r));
  if (platform === 'android') {
    valid = mode !== 'unavailable'
      ? exactly('android-capture-timing-unverified', 'fgs-special-use-play-review-required')
      : bg === 'fgs-data-sync-limited'
        ? exactly('android-fgs-datasynclimit-noncompliant') ||
          exactly('android-fgs-datasynclimit-noncompliant', 'android-boot-fgs-restricted')
        : play
          ? exactly('fgs-not-running', 'fgs-special-use-play-review-required')
          : exactly('demo-capture-disabled') || exactly('usage-permission-missing') ||
            exactly('fgs-capture-disabled-no-backfill');
  } else if (platform === 'ios') {
    valid = mode === 'unavailable'
      ? (!entitlement && exactly('ios-screen-time-unsupported')) ||
        (entitlement && exactly('ios-screen-time-unknown'))
      : mode === 'manual-only'
        ? (!entitlement && exactly('ios-screen-time-denied')) ||
          (entitlement && exactly('ios-screen-time-not-determined'))
        : clock === 'none'
          ? (!entitlement && exactly('ios-aggregate-only-os-unsupported')) ||
            (entitlement && exactly('ios-eu-entitlement-required'))
          : (entitlement && exactly('ios-hardware-verification-pending')) ||
            (!entitlement && exactly('ios-aggregate-overlap-pending'));
  } else {
    valid = exactly(mode === 'unavailable' ? 'desktop-permission-missing' : 'desktop-provenance-unverified');
  }
  if (!valid) return invalid('inconsistent capability reasons');


  return report;
}

export interface AndroidCapabilityInput {
  targetSdk: number;
  hasUsagePermission: boolean;
  fgsMode: AndroidFgsMode;
  hasElapsedRealtimeNanos: boolean;
  captureRunning?: boolean;
  monotonicPreviewRunning?: boolean;
}

export function evaluateAndroidCapability(input: AndroidCapabilityInput): PlatformCapabilityReport {
  if (!Number.isSafeInteger(input.targetSdk) || input.targetSdk < 21) {
    throw new Error('Invalid Android targetSdk');
  }
  if (!input.hasUsagePermission) {
    return parsePlatformCapability({
      platform: 'android',
      captureMode: 'unavailable',
      backgroundExecution: 'none',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: false,
      reasons: ['usage-permission-missing'],
    });
  }
  if (input.fgsMode === 'data-sync') {
    const reasons = ['android-fgs-datasynclimit-noncompliant'];
    if (input.targetSdk >= 35) reasons.push('android-boot-fgs-restricted');
    return parsePlatformCapability({
      platform: 'android',
      captureMode: 'unavailable',
      backgroundExecution: 'fgs-data-sync-limited',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: true,
      reasons: reasons.sort(),
    });
  }
  if (input.fgsMode === 'deferred-only') {
    return parsePlatformCapability({
      platform: 'android',
      captureMode: 'unavailable',
      backgroundExecution: 'none',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: false,
      reasons: ['fgs-capture-disabled-no-backfill'],
    });
  }
  if (input.fgsMode !== 'special-use') return invalid('fgsMode');
  const running = input.captureRunning === true;
  const preview = running && input.monotonicPreviewRunning === true;
  return parsePlatformCapability({
    platform: 'android',
    captureMode: !running ? 'unavailable' : preview ? 'dual-source-monotonic' : 'legacy-wall-polling',
    backgroundExecution: running ? 'fgs-special-use' : 'none',
    clockSource: !running ? 'none' : !preview ? 'wall-clock-only' : input.hasElapsedRealtimeNanos ? 'elapsed-realtime-nanos' : 'elapsed-realtime-ms',
    measurementTier: running ? 'estimated' : 'unavailable',
    supportsLiveTransitions: false,
    supportsIntervalTimeline: false,
    supportsOverlapBounds: false,
    requiresEntitlementReview: false,
    playPolicyReviewRequired: true,
    reasons: [running ? 'android-capture-timing-unverified' : 'fgs-not-running', 'fgs-special-use-play-review-required'],
  });
}

export interface IosCapabilityInput {
  osExportSupported: boolean;
  authorizationStatus: IosAuthWireStatus;
  euDataAccessEntitled: boolean;
  hardwareVerified: boolean;
}

export function evaluateIosCapability(input: IosCapabilityInput): PlatformCapabilityReport {
  if (input.authorizationStatus === 'unsupported') {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'unavailable',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: false,
      reasons: ['ios-screen-time-unsupported'],
    });
  }
  if (input.authorizationStatus === 'denied') {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'manual-only',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: false,
      reasons: ['ios-screen-time-denied'],
    });
  }
  if (input.authorizationStatus === 'notDetermined') {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'manual-only',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: true,
      playPolicyReviewRequired: false,
      reasons: ['ios-screen-time-not-determined'],
    });
  }
  if (input.authorizationStatus === 'unknown') {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'unavailable',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: true,
      playPolicyReviewRequired: false,
      reasons: ['ios-screen-time-unknown'],
    });
  }
  if (!input.osExportSupported) {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'aggregate-only',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: false,
      reasons: ['ios-aggregate-only-os-unsupported'],
    });
  }
  if (input.authorizationStatus !== 'approvedWithDataAccess' || !input.euDataAccessEntitled) {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'aggregate-only',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'none',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: true,
      playPolicyReviewRequired: false,
      reasons: ['ios-eu-entitlement-required'],
    });
  }
  if (!input.hardwareVerified) {
    return parsePlatformCapability({
      platform: 'ios',
      captureMode: 'aggregate-only',
      backgroundExecution: 'os-sandboxed',
      clockSource: 'wall-clock-only',
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: true,
      playPolicyReviewRequired: false,
      reasons: ['ios-hardware-verification-pending'],
    });
  }
  return parsePlatformCapability({
    platform: 'ios',
    captureMode: 'aggregate-only',
    backgroundExecution: 'os-sandboxed',
    clockSource: 'wall-clock-only',
    measurementTier: 'unavailable',
    supportsLiveTransitions: false,
    supportsIntervalTimeline: false,
    supportsOverlapBounds: false,
    requiresEntitlementReview: false,
    playPolicyReviewRequired: false,
    reasons: ['ios-aggregate-overlap-pending'],
  });
}

export interface DesktopCapabilityInput {
  platform: 'macos' | 'windows';
  hasPermission: boolean;
  eventDrivenActive: boolean;
}

export function evaluateDesktopCapability(input: DesktopCapabilityInput): PlatformCapabilityReport {
  const clockSource: ClockSourceKind =
    input.platform === 'macos' ? 'mach-absolute-time' : 'query-performance-counter';
  if (!input.hasPermission) {
    return parsePlatformCapability({
      platform: input.platform,
      captureMode: 'unavailable',
      backgroundExecution: 'continuous-agent',
      clockSource,
      measurementTier: 'unavailable',
      supportsLiveTransitions: false,
      supportsIntervalTimeline: false,
      supportsOverlapBounds: false,
      requiresEntitlementReview: false,
      playPolicyReviewRequired: false,
      reasons: ['desktop-permission-missing'],
    });
  }
  return parsePlatformCapability({
    platform: input.platform,
    captureMode: input.eventDrivenActive ? 'event-driven-live' : 'polling-bracketed',
    backgroundExecution: 'continuous-agent',
    clockSource,
    measurementTier: 'unknown',
    supportsLiveTransitions: false,
    supportsIntervalTimeline: false,
    supportsOverlapBounds: false,
    requiresEntitlementReview: false,
    playPolicyReviewRequired: false,
    reasons: ['desktop-provenance-unverified'],
  });
}
