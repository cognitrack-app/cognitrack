import { performance } from 'node:perf_hooks';
import { normalizeAppId, resolveCategory, type Category } from '@cognitrack/shared';
import type { RawEventInsert, SQLiteStore } from './sqliteStore';
import { LiveTransitionWindow } from './liveTransitionWindow';
import type { BrowserSignal } from './browserProtocol';
import type { Result as ActiveWinResult, Options as ActiveWinOptions } from 'active-win' with { 'resolution-mode': 'import' };

const POLL_INTERVAL_MS = 5_000;
const MAX_SAMPLE_GAP_MS = 2 * POLL_INTERVAL_MS;
const MAX_CLOCK_DRIFT_MS = 1_000;
const IDLE_THRESHOLD_S = 60;

let activeWin: ((options?: ActiveWinOptions) => Promise<ActiveWinResult | undefined>) | null = null;
async function readNativeWindow(): Promise<ActiveWinResult | undefined> {
  if (!activeWin) {
    const mod = await import('active-win');
    activeWin = mod.default ?? mod;
  }
  // active-win 8 supports both flags on macOS. No URL or screen recording
  // permission is needed for an app-name observation.
  return activeWin!({ accessibilityPermission: false, screenRecordingPermission: false });
}

type NativeMonitor = Pick<
  typeof import('electron')['powerMonitor'],
  'getSystemIdleTime' | 'getSystemIdleState' | 'on' | 'off'
>;

/**
 * Electron provides powerMonitor at runtime. Outside the Electron runtime —
 * for example, deterministic unit tests that inject TrackerDependencies — this
 * module must remain loadable, so the native monitor is resolved defensively
 * and fails loudly only if actually used without Electron.
 */
function loadNativePowerMonitor(): NativeMonitor {
  try {
    const electron = require('electron') as typeof import('electron');
    if (!electron.powerMonitor) throw new Error('Missing native monitor');
    return electron.powerMonitor;
  } catch {
    const unavailable = (): never => {
      throw new Error('powerMonitor requires the Electron runtime');
    };
    return {
      getSystemIdleTime: unavailable,
      getSystemIdleState: unavailable,
      on: unavailable,
      off: unavailable,
    };
  }
}

interface TrackerDependencies {
  platform?: NodeJS.Platform;
  monitor: NativeMonitor;
  readActiveWindow: () => Promise<ActiveWinResult | undefined>;
  setInterval: (fn: () => Promise<void>, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: typeof clearInterval;
  now: () => number;
  monotonicNow: () => number;
}
const nativeDependencies: TrackerDependencies = {
  monitor: loadNativePowerMonitor(),
  readActiveWindow: readNativeWindow,
  setInterval,
  clearInterval,
  now: Date.now,
  monotonicNow: () => performance.now(),
};

/**
 * One bracketed poll observation for the Phase 5C.2 provenance pipeline
 * (Phase 5B.2B DesktopCaptureProvenanceRecorder consumer). Contains no app
 * name, window title, URL, or screen content — only timing, idle state, and
 * the presence of a foreground app.
 */
export interface TrackerPollObservation {
  pollStartMonoMs: number;
  pollEndMonoMs: number;
  wallMs: number;
  idleState: 'active' | 'idle' | 'locked' | 'unknown';
  idleSeconds: number | null;
  hasForegroundApp: boolean;
}

type Foreground = { identity: string; appId: string; category: Category };
type Sample = { started: number; wall: number; monotonic: number; idleSeconds: number; foreground: Foreground | null };

/** Store intervals by local day, not the day on which the later poll completed. */
function appendInterval(events: RawEventInsert[], start: number, end: number, foreground: Foreground | null): void {
  while (start < end) {
    const nextMidnight = new Date(start);
    nextMidnight.setHours(24, 0, 0, 0);
    const stop = Math.min(end, nextMidnight.getTime());
    events.push({ timestamp: start, durationMs: stop - start,
      appId: foreground?.appId ?? 'idle', category: foreground?.category ?? 'productive',
      eventType: foreground ? 'active' : 'idle-span', deviceType: 'desktop' });
    start = stop;
  }
}

/**
 * App-level sampling, not continuous screen recording. Attribute each bounded
 * interval to the previously observed foreground app. A baseline, resume,
 * missing sample, lock or suspend is not a switch. Never read title or URL.
 */
export class ActiveWindowTracker {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private generation = 0;
  private pollingGeneration: number | null = null;
  private readonly transitions: LiveTransitionWindow;
  private previous: Sample | null = null;
  private latestWall = 0;
  private locked = false;
  private suspended = false;
  private tabEpoch = 0;
  private tabReadInFlight = false;
  private tabBaseline: { browserAppId: string; connectionId: string; windowId: number; tabId: number } | null = null;
  private tabObservedDay: string | null = null;
  private beginObservation: (() => number) | null = null;
  private pollObserver: ((observation: TrackerPollObservation, generation?: number) => void) | null = null;

  constructor(
    private readonly store: SQLiteStore,
    private readonly ownerIsCurrent: () => boolean,
    private readonly deps: TrackerDependencies = nativeDependencies,
  ) {
    this.transitions = new LiveTransitionWindow(deps.platform ?? process.platform);
  }

  readLiveTransitions() {
    if (!this.valid(this.generation)) {
      this.transitions.clear();
      return null;
    }
    return this.transitions.read(this.deps.now(), this.deps.monotonicNow());
  }

  /**
   * Phase 5C.2: attach the measurement-pipeline provenance feed. The observer
   * receives one bracketed observation per eligible poll and must never break
   * scalar capture: emissions are try/catch-guarded and inert when unset.
   */
  setPollObserver(observer: ((observation: TrackerPollObservation, generation?: number) => void) | null,
    begin: (() => number) | null = null): void {
    this.beginObservation = begin;
    this.pollObserver = observer;
  }

  /** Fence the observer and recorder before any asynchronous window query. */
  private beginProvenancePoll(started: number) {
    const observer = this.pollObserver;
    if (!observer) return null;
    let generation: number | undefined;
    try {
      generation = this.beginObservation?.();
    } catch {
      return null;
    }
    return (hasForegroundApp: boolean, seconds: number | null) => {
      if (observer !== this.pollObserver) return;
      try {
        observer({
          pollStartMonoMs: started,
          pollEndMonoMs: this.deps.monotonicNow(),
          wallMs: this.deps.now(),
          idleState: seconds === null ? this.lastIdleFailure : seconds >= IDLE_THRESHOLD_S ? 'idle' : 'active',
          idleSeconds: seconds,
          hasForegroundApp,
        }, generation);
      } catch {
        console.warn('[tracker] Provenance poll observation failed');
      }
    };
  }

  private lastIdleFailure: 'locked' | 'unknown' = 'unknown';

  private valid(generation: number): boolean {
    return this.running && generation === this.generation && this.ownerIsCurrent() && !this.locked && !this.suspended;
  }

  start(): void {
    if (this.running || !this.ownerIsCurrent()) return;
    // Do not allow a backward wall-clock jump to overlap already stored spans,
    // including across a tracker restart or a process restart.
    this.latestWall = Math.max(this.latestWall, this.store.getLatestCaptureEnd());
    this.running = true;
    this.generation++;
    this.previous = null;
    this.resetBrowserCapture();
    this.locked = false;
    this.suspended = false;
    this.intervalId = this.deps.setInterval(async () => {
      const generation = this.generation;
      if (!this.valid(generation) || this.pollingGeneration === generation) return;
      this.pollingGeneration = generation;
      try { await this.poll(generation); }
      catch {
        if (this.valid(generation)) {
          this.clearObservation();
          console.warn('[tracker] Observation failed; skipping unknown interval');
        }
      } finally { if (this.pollingGeneration === generation) this.pollingGeneration = null; }
    }, POLL_INTERVAL_MS);
    this.deps.monitor.on('lock-screen', this.onLock);
    this.deps.monitor.on('unlock-screen', this.onUnlock);
    this.deps.monitor.on('suspend', this.onSuspend);
    this.deps.monitor.on('resume', this.onResume);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.resetObservation();
    if (this.intervalId !== null) {
      this.deps.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.deps.monitor.off('lock-screen', this.onLock);
    this.deps.monitor.off('unlock-screen', this.onUnlock);
    this.deps.monitor.off('suspend', this.onSuspend);
    this.deps.monitor.off('resume', this.onResume);
  }

  isRunning(): boolean { return this.running; }

  resetBrowserCapture(): void { this.tabEpoch++; this.tabBaseline = null; }
  private clearObservation(): void { this.transitions.clear(); this.previous = null; this.resetBrowserCapture(); }
  private resetObservation(): void { this.generation++; this.clearObservation(); }
  private readonly onLock = () => { this.locked = true; this.resetObservation(); };
  private readonly onUnlock = () => { this.locked = false; this.resetObservation(); };
  private readonly onSuspend = () => { this.suspended = true; this.resetObservation(); };
  private readonly onResume = () => { this.suspended = false; this.resetObservation(); };

  private idleSeconds(): number | null {
    this.lastIdleFailure = 'unknown';
    try {
      const state = this.deps.monitor.getSystemIdleState(IDLE_THRESHOLD_S);
      const seconds = this.deps.monitor.getSystemIdleTime();
      if (state === 'locked') { this.lastIdleFailure = 'locked'; return null; }
      if (state === 'unknown' || !Number.isFinite(seconds) || seconds < 0) return null;
      return seconds;
    } catch { return null; }
  }

  /** Browser identities are transient. Only a verified foreground browser
   * transition is persisted, as a zero-duration event with its app ID. */
  async recordBrowserObservation(signal: BrowserSignal, authorized: () => boolean): Promise<void> {
    const { browser, connectionId, continuous, observation } = signal;
    if (!authorized()) return;
    if (observation.kind === 'blur') {
      if (this.tabBaseline?.connectionId === connectionId) this.resetBrowserCapture();
      return;
    }
    if (!continuous) this.resetBrowserCapture();
    const generation = this.generation;
    let idle = this.idleSeconds();
    if (!this.valid(generation) || idle === null || idle >= IDLE_THRESHOLD_S || this.tabReadInFlight) {
      this.resetBrowserCapture(); return;
    }
    const wall = this.deps.now(), mono = this.deps.monotonicNow();
    if (!Number.isSafeInteger(wall) || wall < this.latestWall) { this.resetBrowserCapture(); return; }
    const epoch = this.tabEpoch;
    this.tabReadInFlight = true;
    try {
      const result = await this.deps.readActiveWindow();
      if (!authorized() || !this.valid(generation) || epoch !== this.tabEpoch) return;
      idle = this.idleSeconds();
      const received = this.deps.monotonicNow(), finishedWall = this.deps.now();
      const latency = received - mono;
      const elapsedWall = finishedWall - wall;
      if (idle === null || idle >= IDLE_THRESHOLD_S || latency < 0 || latency > 2_000 ||
          Math.abs(elapsedWall - latency) > MAX_CLOCK_DRIFT_MS) { this.resetBrowserCapture(); return; }
      const platform = process.platform === 'win32' ? 'win32' : 'darwin';
      const browserAppId = `${platform === 'win32' ? 'win' : 'mac'}.${browser}`;
      const name = result?.owner?.name?.trim();
      if (!name || normalizeAppId(name, platform) !== browserAppId) { this.resetBrowserCapture();return; }
      const baseline = this.tabBaseline;
      const switched = observation.kind === 'activate' && continuous && baseline?.browserAppId === browserAppId &&
        baseline.connectionId === connectionId && baseline.windowId === observation.windowId && baseline.tabId !== observation.tabId;
      const day = new Date(wall).toDateString();
      if (switched || day !== this.tabObservedDay) {
        this.store.insertEvent({ timestamp: wall, appId: browserAppId, category: resolveCategory(browserAppId),
          eventType: switched ? 'tab-switch' : 'tab-baseline', durationMs: 0, deviceType: 'desktop' });
        if (switched) this.transitions.record('tab-switch', mono, received, finishedWall);
        this.tabObservedDay = day;
      }
      this.latestWall = Math.max(this.latestWall, wall);
      this.tabBaseline = { browserAppId, connectionId, windowId: observation.windowId, tabId: observation.tabId };
    } catch { if (epoch === this.tabEpoch) this.resetBrowserCapture(); }
    finally { this.tabReadInFlight = false; }
  }

  private async poll(generation: number): Promise<void> {
    const started = this.deps.monotonicNow();
    const emit = this.beginProvenancePoll(started);
    const before = this.idleSeconds();
    if (before === null) {
      emit?.(false, null);
      this.clearObservation();
      return;
    }
    let idleSeconds = before;
    let foreground: Foreground | null = null;
    if (before < IDLE_THRESHOLD_S) {
      const queryStarted = this.deps.monotonicNow();
      // Retry on a subsequent tick, not inside the failed sampling interval.
      // This also avoids treating a Windows Explorer recovery as a switch.
      const result = await this.deps.readActiveWindow();
      if (!this.valid(generation)) return;
      const after = this.idleSeconds();
      if (after === null || this.deps.monotonicNow() - queryStarted > POLL_INTERVAL_MS) {
        emit?.(false, null);
        this.clearObservation();
        return;
      }
      idleSeconds = after;
      if (after < IDLE_THRESHOLD_S) {
        const name = result?.owner?.name?.trim();
        if (!name) {
          emit?.(false, null);
          this.clearObservation();
          return;
        }
        const appId = normalizeAppId(name, process.platform === 'win32' ? 'win32' : 'darwin');
        // Canonical IDs intentionally collapse aliases (e.g. Warp and Terminal).
        // Keep the observed identity in memory only, so distinct apps can switch.
        foreground = { identity: name.toLowerCase(), appId, category: resolveCategory(appId) };
      }
    }
    if (!this.valid(generation)) return;
    emit?.(foreground !== null, idleSeconds);
    this.observe({ started, wall: this.deps.now(), monotonic: this.deps.monotonicNow(), idleSeconds, foreground });
  }

  private observe(next: Sample): void {
    const prev = this.previous;
    if (!Number.isSafeInteger(next.wall) || next.wall < this.latestWall) {
      this.clearObservation();
      return;
    }
    this.latestWall = next.wall;
    const wallGap = prev ? next.wall - prev.wall : 0;
    const monoGap = prev ? next.monotonic - prev.monotonic : 0;
    if (!prev || wallGap <= 0 || monoGap <= 0 || wallGap > MAX_SAMPLE_GAP_MS || monoGap > MAX_SAMPLE_GAP_MS ||
        Math.abs(wallGap - monoGap) > MAX_CLOCK_DRIFT_MS) {
      if (prev) this.transitions.clear();
      if (prev || !next.foreground || this.tabBaseline?.browserAppId !== next.foreground.appId) this.resetBrowserCapture();
      this.previous = next;
      return;
    }
    if (!next.foreground || (this.tabBaseline && this.tabBaseline.browserAppId !== next.foreground.appId)) this.resetBrowserCapture();
    let change: 'app-switch' | 'became-idle' | 'became-active' | null = null;
    const events: RawEventInsert[] = [];
    if (prev.foreground && next.foreground) {
      appendInterval(events, prev.wall, next.wall, prev.foreground);
      if (prev.foreground.identity !== next.foreground.identity) {
        change = 'app-switch';
        events.push({ timestamp: next.wall, appId: next.foreground.appId, category: next.foreground.category,
          eventType: 'switch', durationMs: 0, deviceType: 'desktop' });
      }
    } else if (prev.foreground) {
      change = 'became-idle';
      // The 60s idle policy permits a short grace period. Split at the
      // observed threshold crossing, clamped to the last known interval.
      const crossed = Math.max(prev.wall, next.wall - Math.max(0, next.idleSeconds - IDLE_THRESHOLD_S) * 1000);
      appendInterval(events, prev.wall, crossed, prev.foreground);
      appendInterval(events, crossed, next.wall, null);
    } else if (next.foreground) {
      change = 'became-active';
      // The OS knows last input, but not which app was used between it and
      // this observation. Close idle there and leave that remainder unknown.
      const input = Math.max(prev.wall, next.wall - next.idleSeconds * 1000);
      appendInterval(events, prev.wall, input, null);
    } else {
      appendInterval(events, prev.wall, next.wall, null);
    }
    this.store.insertEvents(events);
    if (change) this.transitions.record(change, prev.started, next.monotonic, next.wall);
    else this.transitions.advance(next.wall, next.monotonic);
    this.previous = next;
  }
}
