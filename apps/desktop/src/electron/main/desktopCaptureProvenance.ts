/**
 * Desktop capture provenance state machine (Phase 5B.2B).
 *
 * Produces privacy-bounded RawActivityObservation records for macOS and Windows
 * without modifying legacy activeWindowTracker.ts raw metrics or writing to the
 * Phase 5B.1 SQLite journal (journal activation requires Phase 5B.3 retention).
 *
 * Platform note: on macOS, performance.now() / mach_absolute_time pauses during
 * deep sleep. Suspend/resume and shutdown therefore always invalidate the active
 * clock era so pre-sleep and post-sleep ticks are never joined or aligned.
 */
import {
  ClockEraTracker,
  type ClockEraInvalidationReason,
  type RawActivityObservation,
} from '@cognitrack/shared';

export type DesktopPlatform = 'macos' | 'windows';
export type DesktopIdleState = 'active' | 'idle' | 'locked' | 'unknown';

export interface DesktopClockProfile {
  platform: DesktopPlatform;
  clockApi: string;
  pausesDuringSleep: boolean;
  requiresEraResetOnSuspend: boolean;
  idleResolutionMs: number;
}

export function platformClockProfile(platform: DesktopPlatform): DesktopClockProfile {
  return platform === 'macos'
    ? {
        platform: 'macos',
        clockApi: 'performance.now (mach_absolute_time)',
        pausesDuringSleep: true,
        requiresEraResetOnSuspend: true,
        idleResolutionMs: 1_000,
      }
    : {
        platform: 'windows',
        clockApi: 'performance.now (QueryPerformanceCounter)',
        pausesDuringSleep: false,
        requiresEraResetOnSuspend: true,
        idleResolutionMs: 1_000,
      };
}

export interface DesktopProvenanceConfig {
  platform: DesktopPlatform;
  pollIntervalMs: number;
  maxSampleGapMs: number;
  maxWallJumpMs: number;
  maxPollLatencyMs: number;
  idleThresholdSeconds: number;
  ownerIsCurrent: () => boolean;
  hasCapturePermission: () => boolean;
  nextClockId: () => string;
  clockEraTracker: ClockEraTracker;
}

interface BracketSample {
  clockId: string;
  monoStartFloor: number;
  monoEndCeil: number;
  latencyMs: number;
  wallMs: number;
  active: boolean;
}

export interface DesktopPollInput {
  /** Capture from beginPoll() BEFORE starting asynchronous reads. */
  captureGeneration: number;
  pollStartMonoMs: number;
  pollEndMonoMs: number;
  wallMs: number;
  idleState: DesktopIdleState;
  idleSeconds: number;
  hasForegroundApp: boolean;
  accountScope: string;
  sessionToken: string;
}

/** Records monotonic capture brackets and invalidates eras across sleep, lock,
 * reboot, permission loss, clock jumps, poll timeouts, and account changes. */
export class DesktopCaptureProvenanceRecorder {
  private readonly profile: DesktopClockProfile;
  private running = false;
  private captureGeneration = 0;
  private locked = false;
  private suspended = false;
  private previous: BracketSample | null = null;
  private activeScope: string | null = null;
  private activeToken: string | null = null;

  constructor(private readonly config: DesktopProvenanceConfig) {
    this.profile = platformClockProfile(config.platform);
  }

  get clockProfile(): DesktopClockProfile {
    return this.profile;
  }

  beginPoll(): number {
    return this.captureGeneration;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(monoMs: number, wallMs: number, accountScope: string, sessionToken: string): void {
    this.captureGeneration++;
    if (!this.config.ownerIsCurrent()) return;
    if (!Number.isFinite(monoMs) || monoMs < 0 || !Number.isSafeInteger(wallMs) || wallMs < 0) {
      throw new Error('Invalid provenance start timestamps');
    }
    this.running = true;
    this.locked = false;
    this.suspended = false;
    this.previous = null;
    this.activeScope = accountScope;
    this.activeToken = sessionToken;
    this.config.clockEraTracker.beginEra(
      this.config.nextClockId(),
      Math.floor(monoMs),
      wallMs,
      accountScope,
      sessionToken,
    );
  }

  stop(reason: ClockEraInvalidationReason = 'session-ended'): void {
    this.captureGeneration++;
    this.running = false;
    this.previous = null;
    this.activeScope = null;
    this.activeToken = null;
    this.config.clockEraTracker.invalidate(reason);
  }

  onLock(): RawActivityObservation {
    this.captureGeneration++;
    this.locked = true;
    this.previous = null;
    return this.gap('unknown-gap', 'lock-screen');
  }

  onUnlock(): void {
    this.captureGeneration++;
    this.locked = false;
    this.previous = null;
  }

  onSuspend(): RawActivityObservation {
    this.captureGeneration++;
    this.suspended = true;
    this.previous = null;
    if (this.profile.requiresEraResetOnSuspend) {
      this.config.clockEraTracker.invalidate('suspend-resume');
    }
    return this.gap('unknown-gap', 'suspend');
  }

  onResume(monoMs: number, wallMs: number): void {
    this.captureGeneration++;
    this.suspended = false;
    this.previous = null;
    if (!this.running || !this.activeScope || !this.activeToken || !this.config.ownerIsCurrent()) {
      return;
    }
    if (this.profile.requiresEraResetOnSuspend || !this.config.clockEraTracker.active) {
      this.config.clockEraTracker.beginEra(
        this.config.nextClockId(),
        Math.floor(monoMs),
        wallMs,
        this.activeScope,
        this.activeToken,
      );
    }
  }

  onShutdown(): RawActivityObservation {
    this.captureGeneration++;
    this.previous = null;
    this.config.clockEraTracker.invalidate('device-restart');
    this.running = false;
    return this.gap('unavailable', 'device-restart');
  }

  onPermissionLost(): RawActivityObservation {
    this.captureGeneration++;
    this.previous = null;
    return this.gap('unavailable', 'permission-lost');
  }

  private gap(
    kind: 'unknown-gap' | 'unavailable',
    reason: string,
    clockId: string | null = null,
    monoStartMs: number | null = null,
    monoEndMs: number | null = null,
    captureLatencyMs = 0,
  ): RawActivityObservation {
    return {
      source: this.config.platform,
      kind,
      evidenceQuality: 'none',
      clockId,
      monoStartMs,
      monoEndMs,
      captureLatencyMs,
      samplingUncertaintyMs: 0,
      extraRoundingMs: 0,
      reason,
    };
  }

  private qualified(
    kind: 'foreground-active' | 'confirmed-inactive',
    clockId: string,
    monoStartMs: number,
    monoEndMs: number,
    captureLatencyMs: number,
    extraRoundingMs: number,
    gapMs: number,
  ): RawActivityObservation {
    return {
      source: this.config.platform,
      kind,
      evidenceQuality: 'monotonic-bracketed',
      clockId,
      monoStartMs,
      monoEndMs,
      captureLatencyMs,
      // Two sampled states do not prove the activity between polls. The
      // complete inter-sample gap is an uncertainty bound, not a duration claim.
      samplingUncertaintyMs: Math.max(this.config.pollIntervalMs, gapMs),
      extraRoundingMs,
      reason: null,
    };
  }

  observePoll(input: DesktopPollInput): RawActivityObservation[] {
    if (!this.running) {
      return [this.gap('unavailable', 'tracker-stopped')];
    }
    if (!this.config.ownerIsCurrent()) {
      this.stop('account-changed');
      return [this.gap('unavailable', 'account-retired')];
    }
    if (!this.config.hasCapturePermission()) {
      return [this.onPermissionLost()];
    }
    if (this.locked || this.suspended) {
      this.previous = null;
      return [this.gap('unknown-gap', this.suspended ? 'suspended' : 'locked')];
    }
    if (
      !Number.isFinite(input.pollStartMonoMs) ||
      !Number.isFinite(input.pollEndMonoMs) ||
      input.pollStartMonoMs < 0 ||
      input.pollEndMonoMs < input.pollStartMonoMs ||
      !Number.isSafeInteger(input.wallMs) ||
      input.wallMs < 0
    ) {
      this.previous = null;
      this.config.clockEraTracker.invalidate('clock-discontinuity');
      return [this.gap('unknown-gap', 'invalid-clock-sample')];
    }

    const monoStartFloor = Math.floor(input.pollStartMonoMs);
    const era = this.config.clockEraTracker.snapshot();
    if (input.captureGeneration !== this.captureGeneration ||
        (era.startedMonoMs !== null && monoStartFloor < era.startedMonoMs) ||
        (era.lastMonoMs !== null && monoStartFloor < era.lastMonoMs)) {
      this.previous = null;
      return [this.gap('unknown-gap', 'poll-era-mismatch')];
    }
    const monoEndCeil = Math.ceil(input.pollEndMonoMs);
    const latencyMs = monoEndCeil - monoStartFloor;

    const eraCheck = this.config.clockEraTracker.observeSample(
      monoEndCeil,
      input.wallMs,
      this.config.maxWallJumpMs,
      input.accountScope,
      input.sessionToken,
    );
    if (!eraCheck.ok) {
      this.previous = null;
      if (eraCheck.reason === 'account-changed' || eraCheck.reason === 'session-ended') {
        this.running = false;
      }
      return [this.gap('unknown-gap', eraCheck.reason)];
    }

    if (latencyMs > this.config.maxPollLatencyMs) {
      this.previous = null;
      return [
        this.gap(
          'unknown-gap',
          'poll-latency-exceeded',
          eraCheck.clockId,
          monoStartFloor,
          monoEndCeil,
          latencyMs,
        ),
      ];
    }

    if (
      input.idleState === 'locked' ||
      input.idleState === 'unknown' ||
      !Number.isFinite(input.idleSeconds) ||
      input.idleSeconds < 0
    ) {
      this.previous = null;
      return [this.gap('unknown-gap', 'locked-or-unknown-idle', eraCheck.clockId)];
    }

    const isIdle = input.idleSeconds >= this.config.idleThresholdSeconds;
    if ((input.idleState === 'idle') !== isIdle) {
      this.previous = null;
      return [this.gap('unknown-gap', 'contradictory-idle-state', eraCheck.clockId)];
    }
    if (!isIdle && !input.hasForegroundApp) {
      this.previous = null;
      return [this.gap('unknown-gap', 'missing-foreground-observation', eraCheck.clockId)];
    }

    const current: BracketSample = {
      clockId: eraCheck.clockId,
      monoStartFloor,
      monoEndCeil,
      latencyMs,
      wallMs: input.wallMs,
      active: !isIdle,
    };

    const prev = this.previous;
    this.previous = current;

    if (!prev || prev.clockId !== current.clockId) {
      return [this.gap('unknown-gap', 'baseline-sample', current.clockId)];
    }

    const gapMs = current.monoEndCeil - prev.monoEndCeil;
    if (gapMs <= 0 || current.monoStartFloor - prev.monoEndCeil > this.config.maxSampleGapMs || gapMs > this.config.maxSampleGapMs) {
      return [this.gap('unknown-gap', 'sample-gap', current.clockId)];
    }

    const bracketLatency = prev.latencyMs + current.latencyMs;
    const idleRounding = this.profile.idleResolutionMs;
    const results: RawActivityObservation[] = [];

    if (prev.active && current.active) {
      results.push(
        this.qualified(
          'foreground-active',
          current.clockId,
          prev.monoEndCeil,
          current.monoEndCeil,
          bracketLatency,
          0,
          gapMs,
        ),
      );
    } else if (prev.active && !current.active) {
      // getSystemIdleTime() has 1-second integer resolution. Split conservatively
      // at the threshold crossing and propagate idleResolutionMs rounding error.
      const overThresholdMs =
        Math.max(0, Math.floor(input.idleSeconds) - this.config.idleThresholdSeconds) * 1_000;
      const crossed = Math.max(prev.monoEndCeil, current.monoEndCeil - overThresholdMs);
      if (crossed > prev.monoEndCeil) {
        results.push(
          this.qualified(
            'foreground-active',
            current.clockId,
            prev.monoEndCeil,
            crossed,
            bracketLatency,
            idleRounding,
            gapMs,
          ),
        );
      }
      if (current.monoEndCeil > crossed) {
        results.push(
          this.qualified(
            'confirmed-inactive',
            current.clockId,
            crossed,
            current.monoEndCeil,
            bracketLatency,
            idleRounding,
            gapMs,
          ),
        );
      }
    } else if (!prev.active && current.active) {
      // OS reports last input time (1s granularity), not which app ran between
      // last input and this poll. Leave the post-input tail explicitly unknown.
      const lastInputMono = Math.max(
        prev.monoEndCeil,
        current.monoEndCeil - Math.floor(input.idleSeconds) * 1_000,
      );
      if (lastInputMono > prev.monoEndCeil) {
        results.push(
          this.qualified(
            'confirmed-inactive',
            current.clockId,
            prev.monoEndCeil,
            lastInputMono,
            bracketLatency,
            idleRounding,
            gapMs,
          ),
        );
      }
      if (current.monoEndCeil > lastInputMono) {
        results.push(
          this.gap(
            'unknown-gap',
            'idle-to-active-unattributed',
            current.clockId,
            lastInputMono,
            current.monoEndCeil,
            bracketLatency,
          ),
        );
      }
    } else {
      results.push(
        this.qualified(
          'confirmed-inactive',
          current.clockId,
          prev.monoEndCeil,
          current.monoEndCeil,
          bracketLatency,
          idleRounding,
          gapMs,
        ),
      );
    }

    return results;
  }
}
