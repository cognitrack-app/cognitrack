import { powerMonitor } from 'electron';
import { normalizeAppId, resolveCategory } from '@cognitrack/shared';
import type { SQLiteStore } from './sqliteStore';

// Lazily load active-win so native activity collection starts only when needed.
import type { Result as ActiveWinResult } from 'active-win' with { 'resolution-mode': 'import' };

const POLL_INTERVAL_MS = 5_000; // 5-second poll (PRD spec)
const IDLE_THRESHOLD_S = 60; // 60s of no input = idle / break

// Windows explorer.exe restart handling
const MAX_ACTIVE_WIN_RETRIES = 3;
const ACTIVE_WIN_RETRY_BASE_MS = 1000;

let activeWin: (() => Promise<ActiveWinResult | undefined>) | null = null;

/**
 * Lazily loads active-win at runtime.
 * Caches the function so the dynamic import only runs once.
 */
async function getActiveWin(): Promise<() => Promise<ActiveWinResult | undefined>> {
  if (activeWin) return activeWin;
  const mod = await import('active-win');
  activeWin = mod.default ?? mod;
  return activeWin!;
}

/**
 * Resets the active-win cache to force re-initialization.
 * Called when explorer.exe restarts on Windows to recover from stale state.
 */
function resetActiveWinCache(): void {
  activeWin = null;
}

interface TrackerDependencies {
  monitor: Pick<typeof powerMonitor, 'getSystemIdleTime' | 'on' | 'off'>;
  readActiveWindow: () => Promise<ActiveWinResult | undefined>;
  setInterval: (fn: () => Promise<void>, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: typeof clearInterval;
}

const nativeDependencies: TrackerDependencies = {
  monitor: powerMonitor,
  readActiveWindow: async () => (await getActiveWin())(),
  setInterval,
  clearInterval,
};

/**
 * ActiveWindowTracker
 *
 * Polls the OS every 5 seconds for the frontmost window.
 * Extracts ONLY the app name — window title and URL are explicitly never read.
 * Converts the raw name to a canonical appId via normalizeAppId() then
 * resolves its cognitive category, and writes a raw event to SQLite.
 *
 * Privacy boundary (v6 PRD §13.3):
 *   ✅  win.owner.name   — only field used
 *   ❌  win.title        — could contain sensitive content, never read
 *   ❌  win.url          — exposes browser history, never read
 */
export class ActiveWindowTracker {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private lastAppId: string | null = null;
  private lastSwitchTs = Date.now();
  private running = false;
  private generation = 0;
  private pollingGeneration: number | null = null;
  /**
   * DESK-01 FIX: True while we are in a continuous idle session.
   * Without this guard, poll() calls recordBreak() every 5 s while idle,
   * flooding SQLite with duplicate idle rows. detectBreakEvents() looks for
   * gaps ≥ 5 min between consecutive events — with rows 5 s apart no gap
   * ever qualifies, so break_events is always []. We insert ONE idle marker
   * per idle session and clear the flag when the user becomes active again.
   */
  private isIdle = false;

  constructor(
    private readonly store: SQLiteStore,
    private readonly ownerIsCurrent: () => boolean,
    private readonly deps = nativeDependencies,
  ) {}

  private valid(generation: number): boolean {
    return this.running && generation === this.generation && this.ownerIsCurrent();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  start(): void {
    if (this.running || !this.ownerIsCurrent()) return;
    this.running = true;
    const generation = ++this.generation;
    this.lastAppId = null;
    this.lastSwitchTs = Date.now();
    this.isIdle = false;

    this.intervalId = this.deps.setInterval(async () => {
      if (!this.valid(generation) || this.pollingGeneration === generation) return;
      this.pollingGeneration = generation;
      try { await this.poll(generation); }
      catch (error) { console.error('[tracker] Poll error:', error); }
      finally { if (this.pollingGeneration === generation) this.pollingGeneration = null; }
    }, POLL_INTERVAL_MS);

    this.deps.monitor.on('lock-screen', this.onSystemIdle);
    this.deps.monitor.on('suspend', this.onSystemIdle);

    console.log('[tracker] Started (5s poll interval)');
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.generation++;

    if (this.intervalId) {
      this.deps.clearInterval(this.intervalId);
      this.intervalId = null;
    }

    this.deps.monitor.off('lock-screen', this.onSystemIdle);
    this.deps.monitor.off('suspend', this.onSystemIdle);

    console.log('[tracker] Stopped');
  }

  isRunning(): boolean {
    return this.running;
  }

  // ── Core poll logic ───────────────────────────────────────────────────────

  private async poll(generation: number): Promise<void> {
    if (!this.valid(generation)) return;
    // Check OS-level idle time first — no point querying active window if idle
    const idleSeconds = this.deps.monitor.getSystemIdleTime();
    if (idleSeconds >= IDLE_THRESHOLD_S) {
      this.recordBreak();
      return;
    }

    let result: ActiveWinResult | undefined;
    try {
      result = await this.deps.readActiveWindow();
    } catch (err) {
      // active-win can throw when Accessibility permissions are missing on macOS,
      // or when explorer.exe restarts on Windows.
      // On Windows, retry with exponential backoff to recover from explorer.exe restart.
      if (!this.valid(generation)) return;
      if (process.platform === 'win32') {
        await this.handleActiveWinError(err, generation);
      } else {
        console.warn('[tracker] active-win error (skipping tick):', err);
      }
      return;
    }

    if (!result || !this.valid(generation)) return;

    // ✅ PRIVACY: Only read owner.name (process/app name)
    // ❌ NEVER access result.title or result.url
    const rawName = result.owner?.name ?? '';
    if (!rawName) return;

    const appId = normalizeAppId(rawName, process.platform === 'win32' ? 'win32' : 'darwin');
    const category = resolveCategory(appId);
    const now = Date.now();

    // Only record an event when the foreground app actually changes
    if (appId !== this.lastAppId) {
      const durationMs = now - this.lastSwitchTs;

      this.store.insertEvent({
        timestamp: now,
        appId,
        category,
        eventType: 'switch',
        durationMs,
        deviceType: 'desktop',
      });

      this.lastAppId = appId;
      this.lastSwitchTs = now;
      // DESK-01 FIX: Returning from idle — clear the guard so the next
      // break period will insert a fresh idle marker.
      this.isIdle = false;
    }
  }

  /**
   * Handles active-win errors on Windows with retry logic for explorer.exe restarts.
   * Uses exponential backoff: 1s, 2s, 4s... up to MAX_ACTIVE_WIN_RETRIES attempts.
   */
  private async handleActiveWinError(err: unknown, generation: number): Promise<void> {
    console.warn('[tracker] active-win error on Windows, attempting recovery:', err);

    // Reset the active-win cache to force re-initialization
    resetActiveWinCache();

    for (let attempt = 1; attempt <= MAX_ACTIVE_WIN_RETRIES; attempt++) {
      const delay = ACTIVE_WIN_RETRY_BASE_MS * Math.pow(2, attempt - 1);
      console.log(`[tracker] Retrying active-win (attempt ${attempt}/${MAX_ACTIVE_WIN_RETRIES}) after ${delay}ms`);

      await new Promise(resolve => setTimeout(resolve, delay));
      if (!this.valid(generation)) return;

      try {
        const result = await this.deps.readActiveWindow();
        if (!this.valid(generation)) return;
        if (result) {
          console.log('[tracker] active-win recovered successfully');
          return;
        }
      } catch (retryErr) {
        console.warn(`[tracker] active-win retry ${attempt} failed:`, retryErr);
      }
    }

    console.error('[tracker] active-win failed to recover after all retries');
  }

  // ── System idle handler (arrow fn so `this` is always bound) ─────────────

  private readonly onSystemIdle = (): void => {
    this.recordBreak();
  };

  private recordBreak(): void {
    // DESK-01 FIX: Only insert ONE idle event per continuous idle session.
    // poll() calls this every 5 s while idleSeconds >= threshold; without
    // this guard a 10-minute break generates ~120 duplicate SQLite rows,
    // and detectBreakEvents() never finds a gap >= 5 min between them.
    if (!this.running || !this.ownerIsCurrent() || this.isIdle) return;
    this.isIdle = true;

    const now = Date.now();
    this.store.insertEvent({
      timestamp: now,
      appId: 'idle',
      category: 'productive', // category is irrelevant for idle events
      eventType: 'idle',
      durationMs: 0,
      deviceType: 'desktop',
    });
    // Reset tracking state so we don't compute a huge duration on resume
    this.lastAppId = null;
    this.lastSwitchTs = now;
  }
}
