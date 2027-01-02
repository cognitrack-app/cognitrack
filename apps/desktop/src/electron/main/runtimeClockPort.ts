/**
 * Runtime clock port adapter (Phase 5C.2).
 *
 * Adapts the authoritative Phase 5B.2A ClockEraTracker to the Phase 5C.1
 * MeasurementRuntime ClockPort contract. All alignment math stays in the
 * existing algorithms; this adapter adds no calculation of its own.
 *
 * The time-authority source is injected: Phase 5C.4 wires the authenticated
 * peer-clock / trusted-UTC calibration exchanges here. Until a production
 * authority is approved, inject a deterministic simulator (tests) or a
 * provider that returns null (calibration honestly unavailable — the runtime
 * degrades and never fabricates UTC alignment).
 */
import {
  ClockEraTracker,
  type ClockPort,
  type ClockPolicy,
} from '@cognitrack/shared';

export interface RuntimeClockPortConfig {
  clockEraTracker: ClockEraTracker;
  policy: ClockPolicy;
  nextClockId: () => string;
  /**
   * Time-authority adapter: resolves one authenticated evidence sample, or
   * null when no verified authority is available. Must never fabricate
   * accuracy bounds.
   */
  requestEvidence: () => Promise<unknown | null>;
  /** Wall-vs-monotonic jump tolerance for era discontinuity detection. */
  maxWallJumpMs?: number;
}

export function createRuntimeClockPort(config: RuntimeClockPortConfig): ClockPort {
  const maxWallJumpMs = config.maxWallJumpMs ?? 60_000;
  let scopeKey = '';
  let sessionToken = '';
  return {
    eraSnapshot: () => config.clockEraTracker.snapshot(),
    currentAnchor: () => config.clockEraTracker.currentAnchor,
    beginEra: params => {
      scopeKey = params.scopeKey;
      sessionToken = params.sessionToken;
      config.clockEraTracker.beginEra(
        config.nextClockId(),
        Math.floor(params.monoMs),
        params.wallMs,
        params.scopeKey,
        params.sessionToken,
      );
    },
    installAnchor: evidence => config.clockEraTracker.installAnchor(evidence, config.policy),
    calibrationStatus: atMonoMs =>
      config.clockEraTracker.calibrationStatus(atMonoMs, config.policy),
    observeSample: params =>
      // The Phase 5B.2A tracker returns the exact shared ObserveSampleResult
      // union; pass it through without reinterpreting.
      config.clockEraTracker.observeSample(
        Math.floor(params.monoMs),
        params.wallMs,
        maxWallJumpMs,
        scopeKey,
        sessionToken,
      ),
    alignWindow: (monoStartMs, monoEndMs) => {
      const aligned = config.clockEraTracker.alignInterval(
        monoStartMs,
        monoEndMs,
        config.policy,
        0,
        0,
      );
      if (!aligned) return null;
      return {
        startEpochMs: aligned.startEpochMs,
        endEpochMs: aligned.endEpochMs,
        uncertaintyMs: aligned.uncertaintyMs,
      };
    },
    requestCalibration: async () => {
      const era = config.clockEraTracker.currentClockId;
      const evidence = await config.requestEvidence();
      if (era === null || era !== config.clockEraTracker.currentClockId) {
        return { accepted: false, reason: 'stale-era' };
      }
      if (evidence === null || evidence === undefined) {
        return { accepted: false, reason: 'no-authority-evidence' };
      }
      return config.clockEraTracker.installAnchor(evidence, config.policy);
    },
    invalidateEra: reason => config.clockEraTracker.invalidate(reason),
  };
}