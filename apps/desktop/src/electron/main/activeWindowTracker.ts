import { powerMonitor } from 'electron';
import { performance } from 'node:perf_hooks';
import { normalizeAppId, resolveCategory, type Category } from '@cognitrack/shared';
import type { RawEventInsert, SQLiteStore } from './sqliteStore';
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

interface TrackerDependencies {
  monitor: Pick<typeof powerMonitor, 'getSystemIdleTime' | 'getSystemIdleState' | 'on' | 'off'>;
  readActiveWindow: () => Promise<ActiveWinResult | undefined>;
  setInterval: (fn: () => Promise<void>, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: typeof clearInterval;
  now: () => number;
  monotonicNow: () => number;
}
const nativeDependencies: TrackerDependencies = {
  monitor: powerMonitor,
  readActiveWindow: readNativeWindow,
  setInterval,
  clearInterval,
  now: Date.now,
  monotonicNow: () => performance.now(),
};

type Foreground = { identity: string; appId: string; category: Category };
type Sample = { wall: number; monotonic: number; idleSeconds: number; foreground: Foreground | null };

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
  private previous: Sample | null = null;
  private latestWall = 0;
  private locked = false;
  private suspended = false;

  constructor(
    private readonly store: SQLiteStore,
    private readonly ownerIsCurrent: () => boolean,
    private readonly deps: TrackerDependencies = nativeDependencies,
  ) {}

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
    this.locked = false;
    this.suspended = false;
    this.intervalId = this.deps.setInterval(async () => {
      const generation = this.generation;
      if (!this.valid(generation) || this.pollingGeneration === generation) return;
      this.pollingGeneration = generation;
      try { await this.poll(generation); }
      catch {
        if (this.valid(generation)) {
          this.previous = null;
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

  private resetObservation(): void { this.generation++; this.previous = null; }
  private readonly onLock = () => { this.locked = true; this.resetObservation(); };
  private readonly onUnlock = () => { this.locked = false; this.resetObservation(); };
  private readonly onSuspend = () => { this.suspended = true; this.resetObservation(); };
  private readonly onResume = () => { this.suspended = false; this.resetObservation(); };

  private idleSeconds(): number | null {
    const state = this.deps.monitor.getSystemIdleState(IDLE_THRESHOLD_S);
    const seconds = this.deps.monitor.getSystemIdleTime();
    if (state === 'locked' || state === 'unknown' || !Number.isFinite(seconds) || seconds < 0) return null;
    return seconds;
  }

  private async poll(generation: number): Promise<void> {
    const before = this.idleSeconds();
    if (before === null) { this.previous = null; return; }
    let idleSeconds = before;
    let foreground: Foreground | null = null;
    if (before < IDLE_THRESHOLD_S) {
      const started = this.deps.monotonicNow();
      // Retry on a subsequent tick, not inside the failed sampling interval.
      // This also avoids treating a Windows Explorer recovery as a switch.
      const result = await this.deps.readActiveWindow();
      if (!this.valid(generation)) return;
      const after = this.idleSeconds();
      if (after === null || this.deps.monotonicNow() - started > POLL_INTERVAL_MS) {
        this.previous = null; return;
      }
      idleSeconds = after;
      if (after < IDLE_THRESHOLD_S) {
        const name = result?.owner?.name?.trim();
        if (!name) { this.previous = null; return; }
        const appId = normalizeAppId(name, process.platform === 'win32' ? 'win32' : 'darwin');
        // Canonical IDs intentionally collapse aliases (e.g. Warp and Terminal).
        // Keep the observed identity in memory only, so distinct apps can switch.
        foreground = { identity: name.toLowerCase(), appId, category: resolveCategory(appId) };
      }
    }
    if (!this.valid(generation)) return;
    this.observe({ wall: this.deps.now(), monotonic: this.deps.monotonicNow(), idleSeconds, foreground });
  }

  private observe(next: Sample): void {
    const prev = this.previous;
    if (!Number.isSafeInteger(next.wall) || next.wall < this.latestWall) {
      this.previous = null;
      return;
    }
    this.latestWall = next.wall;
    const wallGap = prev ? next.wall - prev.wall : 0;
    const monoGap = prev ? next.monotonic - prev.monotonic : 0;
    if (!prev || wallGap <= 0 || monoGap <= 0 || wallGap > MAX_SAMPLE_GAP_MS || monoGap > MAX_SAMPLE_GAP_MS ||
        Math.abs(wallGap - monoGap) > MAX_CLOCK_DRIFT_MS) {
      this.previous = next;
      return;
    }
    const events: RawEventInsert[] = [];
    if (prev.foreground && next.foreground) {
      appendInterval(events, prev.wall, next.wall, prev.foreground);
      if (prev.foreground.identity !== next.foreground.identity) {
        events.push({ timestamp: next.wall, appId: next.foreground.appId, category: next.foreground.category,
          eventType: 'switch', durationMs: 0, deviceType: 'desktop' });
      }
    } else if (prev.foreground) {
      // The 60s idle policy permits a short grace period. Split at the
      // observed threshold crossing, clamped to the last known interval.
      const crossed = Math.max(prev.wall, next.wall - Math.max(0, next.idleSeconds - IDLE_THRESHOLD_S) * 1000);
      appendInterval(events, prev.wall, crossed, prev.foreground);
      appendInterval(events, crossed, next.wall, null);
    } else if (next.foreground) {
      // The OS knows last input, but not which app was used between it and
      // this observation. Close idle there and leave that remainder unknown.
      const input = Math.max(prev.wall, next.wall - next.idleSeconds * 1000);
      appendInterval(events, prev.wall, input, null);
    } else {
      appendInterval(events, prev.wall, next.wall, null);
    }
    this.store.insertEvents(events);
    this.previous = next;
  }
}
