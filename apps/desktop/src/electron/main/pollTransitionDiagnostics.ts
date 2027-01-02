/**
 * Live transition evidence window (Phase 5C.2).
 *
 * Pure, dependency-injected classifier that preserves the distinction between
 * application switching, browser-tab activation, idle time, and confirmed
 * device activity. Poll-bracketed transitions carry the observation's own
 * conservative uncertainty; browser notifications are DELAYED deliveries and
 * can never establish an exact action timestamp — they keep their full
 * latency bound as uncertainty and are never promoted to confirmed activity.
 *
 * Privacy: events contain only transition kinds, monotonic brackets, and
 * uncertainty bounds. No app names, window titles, URLs, tab IDs, or screen
 * content ever reach an event.
 */
import type { RawActivityObservation } from '@cognitrack/shared';

export type LiveTransitionSource = 'poll-bracketed' | 'browser-notification';

export type LiveTransitionKind =
  | 'device-activity-start'
  | 'device-activity-stop'
  | 'browser-tab-activation'
  | 'browser-blur'
  | 'unknown-gap';

export interface LiveTransitionEvent {
  kind: LiveTransitionKind;
  source: LiveTransitionSource;
  clockId: string | null;
  /** Null when the true start is unknown (e.g. during an evidence gap). */
  monoStartMs: number | null;
  /** Null when the true end is unknown. */
  monoEndMs: number | null;
  /** Explicit conservative bound carried forward from the evidence. */
  timingUncertaintyMs: number;
  /** False for browser notifications: delivery was delayed, action time unknown. */
  exactTimestamp: boolean;
}

export interface BrowserNotificationLike {
  kind: 'blur' | 'focus' | 'activate' | 'snapshot';
}

export interface PollTransitionDiagnosticsConfig {
  /** Bounded event buffer; oldest events are dropped beyond this size. */
  maxBufferedEvents?: number;
}

const DEFAULT_MAX_BUFFERED = 512;

type KnownState = 'active' | 'inactive';

export class PollTransitionDiagnostics {
  private readonly maxBufferedEvents: number;
  private events: LiveTransitionEvent[] = [];
  private dropped = 0;
  private lastKnownState: KnownState | null = null;
  private lastClockId: string | null = null;

  constructor(config: PollTransitionDiagnosticsConfig = {}) {
    const max = config.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new Error('Invalid maxBufferedEvents');
    }
    this.maxBufferedEvents = max;
  }

  get droppedEventCount(): number {
    return this.dropped;
  }

  /**
   * Ingest Phase 5B.2B recorder observations. Bracketed active/inactive spans
   * produce confirmed device-activity transitions; gaps and unavailable
   * evidence break continuity and are reported as unknown-gap, never as
   * activity.
   */
  observePollObservations(observations: readonly RawActivityObservation[]): void {
    for (const observation of observations) {
      const bracketed =
        observation.monoStartMs !== null &&
        observation.monoEndMs !== null &&
        observation.monoEndMs > observation.monoStartMs;
      if (
        observation.kind === 'foreground-active' ||
        observation.kind === 'confirmed-inactive'
      ) {
        if (!bracketed) {
          this.recordGap(observation.clockId);
          continue;
        }
        const uncertainty =
          observation.captureLatencyMs +
          observation.samplingUncertaintyMs +
          observation.extraRoundingMs;
        if (observation.kind === 'foreground-active') {
          // A start is emitted after confirmed inactivity AND after unknown
          // gaps: activity may have begun during the gap, and the bracket is
          // the first proven moment. This is conservative — it never claims
          // the gap itself was inactive.
          if (this.lastKnownState !== 'active') {
            this.push({
              kind: 'device-activity-start',
              source: 'poll-bracketed',
              clockId: observation.clockId,
              monoStartMs: observation.monoStartMs,
              monoEndMs: observation.monoEndMs,
              timingUncertaintyMs: uncertainty,
              exactTimestamp: true,
            });
          }
          this.lastKnownState = 'active';
        } else {
          if (this.lastKnownState === 'active') {
            this.push({
              kind: 'device-activity-stop',
              source: 'poll-bracketed',
              clockId: observation.clockId,
              monoStartMs: observation.monoStartMs,
              monoEndMs: observation.monoEndMs,
              timingUncertaintyMs: uncertainty,
              exactTimestamp: true,
            });
          }
          this.lastKnownState = 'inactive';
        }
        this.lastClockId = observation.clockId;
        continue;
      }
      // device-state-interactive, unknown-gap, unavailable: continuity broken.
      this.recordGap(observation.clockId);
    }
  }

  /**
   * Ingest a delayed browser notification. The action happened somewhere in
   * [received - latencyBoundMs, received]; the event therefore has no exact
   * start, keeps the full latency bound as uncertainty, and never alters
   * confirmed device-activity continuity.
   */
  observeBrowserSignal(
    notification: BrowserNotificationLike,
    receivedMonoMs: number,
    latencyBoundMs: number,
  ): void {
    if (
      !Number.isSafeInteger(receivedMonoMs) ||
      receivedMonoMs < 0 ||
      !Number.isSafeInteger(latencyBoundMs) ||
      latencyBoundMs < 0
    ) {
      throw new Error('Invalid browser signal timing');
    }
    const kind: LiveTransitionKind =
      notification.kind === 'blur' ? 'browser-blur' : 'browser-tab-activation';
    this.push({
      kind,
      source: 'browser-notification',
      clockId: this.lastClockId,
      monoStartMs: null,
      monoEndMs: receivedMonoMs,
      timingUncertaintyMs: latencyBoundMs,
      exactTimestamp: false,
    });
  }

  /** Drain and clear buffered events. */
  drainEvents(): LiveTransitionEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }

  /** Reset continuity and buffers (account retirement / stop). */
  reset(): void {
    this.events = [];
    this.dropped = 0;
    this.lastKnownState = null;
    this.lastClockId = null;
  }

  private recordGap(clockId: string | null): void {
    if (this.lastKnownState !== null) {
      this.push({
        kind: 'unknown-gap',
        source: 'poll-bracketed',
        clockId: clockId ?? this.lastClockId,
        monoStartMs: null,
        monoEndMs: null,
        timingUncertaintyMs: 0,
        exactTimestamp: false,
      });
    }
    this.lastKnownState = null;
  }

  private push(event: LiveTransitionEvent): void {
    this.events.push(event);
    if (this.events.length > this.maxBufferedEvents) {
      this.events.shift();
      this.dropped++;
    }
  }
}