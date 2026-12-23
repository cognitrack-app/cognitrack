import { calculateCognitiveDebt, calculateCategoryPercentages, SYNC_PAYLOAD_SCHEMA_VERSION, COGNITIVE_MODEL_VERSION, FIVE_MIN_MS } from '@cognitrack/shared';
import type { AppEvent, DesktopSyncPayload, CategoryBreakdown, DesktopCategoryBreakdown } from '@cognitrack/shared';
import type { TrayStats } from '../preload/index';
import type { SQLiteStore } from './sqliteStore';
import type { SyncEngine } from '@cognitrack/sync-engine';
import type { ActiveWindowTracker } from './activeWindowTracker';
import { getTodayDateString } from './utils';
import { extractBreakEvents, getObservedBreaks } from './breakExtractor';

/**
 * BatchProcessor
 *
 * Reads raw app_events from SQLite for a given date, runs the shared
 * cognitive engine over them, persists the 11-scalar summary back to
 * daily_metrics, and pushes it into the SyncEngine offline queue.
 *
 * Persists the outbox before updating the local daily snapshot, then
 * optionally publishes live stats to the owning renderer session.
 *
 * This is the ONLY place calculateCognitiveDebt() is called on desktop.
 * Called:
 *   - From the per-account adaptive scheduler in index.ts
 *   - On account retirement or startup to recover unprocessed stored events
 *   - On app quit to persist the final stored events
 */
export function persistBatch(
  store: SQLiteStore,
  syncEngine: SyncEngine,
  userId: string,
  deviceId: string,
  publishStats?: ((stats: TrayStats) => void) | null,
  // HIGH-7 FIX: tracker is required to read isRunning() for the live stats
  // push. Previously isTracking was hardcoded to `true`, which caused the
  // tray UI to revert to "tracking active" after every hourly batch even
  // when the user had paused tracking.
  tracker?: ActiveWindowTracker | null,
  date = getTodayDateString(),
): boolean {
  const rawEvents = store.getEventsForDate(date);

  if (rawEvents.length === 0) {
    console.log(`[batch] No events for ${date}, skipping`);
    return false;
  }

  // ── Run the shared cognitive state machine ─────────────────────────────────────
  // Active spans advance the residue clock only, never generate switches or focus rewards.
  const cognitiveEvents: AppEvent[] = rawEvents.flatMap(event =>
    event.eventType === 'switch' || event.eventType === 'tab-switch' || event.eventType === 'break' || event.eventType === 'active'
      ? [{ ...event, eventType: event.eventType === 'tab-switch' ? 'switch' : event.eventType }] : []);
  for (const span of getObservedBreaks(rawEvents)) {
    cognitiveEvents.push({ id: `idle-${span.start}`, timestamp: span.start, appId: 'idle', category: 'productive',
      eventType: 'break', durationMs: span.end - span.start, deviceType: 'desktop' });
  }
  const report = calculateCognitiveDebt(cognitiveEvents);

  // ── Compute category breakdown (total durationMs per category) ────────────
  const durationByCategory: Record<string, number> = {};
  let totalFocusedMs = 0;

  // Legacy days contain only switch rows with a historically misattributed
  // duration. Preserve their best-effort totals on replay. Once sampled spans
  // exist, count measured active spans only (never mix old guesses into them).
  const sampled = rawEvents.some(e => e.eventType === 'active' || e.eventType === 'idle-span');
  for (const e of rawEvents) {
    if (e.eventType !== (sampled ? 'active' : 'switch')) continue;
    durationByCategory[e.category] = (durationByCategory[e.category] ?? 0) + e.durationMs;
    if (e.category === 'productive' || e.category === 'tools') {
      totalFocusedMs += e.durationMs;
    }
  }

  const totalDuration = Object.values(durationByCategory).reduce((a, b) => a + b, 0);

  // Use shared calculateCategoryPercentages for cross-platform parity (ENG-15).
  // This ensures identical results on phone, desktop, and Cloud Functions.
  const categoryBreakdown: CategoryBreakdown = calculateCategoryPercentages(durationByCategory, totalDuration);

  // Ensure we have a DesktopCategoryBreakdown shape for the payload.
  // calculateCategoryPercentages returns CategoryBreakdown (5 categories:
  // productive, tools, social, entertainment, passiveWaste), which matches
  // DesktopCategoryBreakdown (also tools + the other 4).
  const desktopCategoryBreakdown: DesktopCategoryBreakdown = {
    productive: categoryBreakdown.productive,
    tools: categoryBreakdown.tools,
    social: categoryBreakdown.social,
    entertainment: categoryBreakdown.entertainment,
    passiveWaste: categoryBreakdown.passiveWaste,
  };

  const switchEvents = rawEvents.filter(e => e.eventType === 'switch' || e.eventType === 'tab-switch');
  const tabEvents = switchEvents.filter(e => e.eventType === 'tab-switch');
  const observedTabs = tabEvents.length > 0 || rawEvents.some(e => e.eventType === 'tab-baseline');
  const hourlyTabSwitches = Array<number>(24).fill(0);
  for (const event of tabEvents) hourlyTabSwitches[new Date(event.timestamp).getHours()]!++;
  const totalSwitches    = switchEvents.length;
  const hourlySwitches = Array<number>(24).fill(0);
  for (const event of switchEvents) hourlySwitches[new Date(event.timestamp).getHours()]!++;
  const totalFocusedTime = totalFocusedMs / 3_600_000; // ms → hours

  // PEAK VELOCITY FIX: O(n) two-pointer 5-minute sliding window.
  // Previous implementation counted max switches per 1-hour bucket, which
  // masked sub-hour bursts. E.g. 30 switches in 5 min within a quiet hour
  // = 6/min peak — old algo would report 30/60 = 0.5/min (12× undercount).
  // New: two-pointer expiry — left pointer expires events outside window,
  // right pointer advances once. O(n) total, correct at any granularity.
  let switchVelocityPeak = 0;
  let left = 0;
  for (let right = 0; right < switchEvents.length; right++) {
    const windowStart = switchEvents[right]!.timestamp - FIVE_MIN_MS;
    while ((switchEvents[left]?.timestamp ?? 0) < windowStart) left++;
    const rate = (right - left + 1) / 5; // switches per minute
    if (rate > switchVelocityPeak) switchVelocityPeak = rate;
  }

  // Only measured idle spans form break records; no wall-clock extrapolation.
  const break_events = extractBreakEvents(rawEvents, report.hourlyDebt);

  // ── Build Firestore payload (11 scalars, zero raw data) ───────────────────
  const payload: DesktopSyncPayload = {
    deviceId,
    platform:            process.platform as 'win32' | 'darwin',
    cognitiveDebt:       report.cognitiveDebt,
    cognitiveLoadPct:    report.cognitiveLoadPct,
    wmCapacityRemaining: report.wmCapacityRemaining,
    residueAtEOD:        report.residueAtEOD,
    totalSwitches,
    totalFocusedTime,
    switchVelocityPeak,
    peakLoadHour:        report.peakLoadHour,
    hourlyLoad:          report.hourlyDebt,
    break_events,
    lastUpdated:         new Date().toISOString(),
    schemaVersion:       SYNC_PAYLOAD_SCHEMA_VERSION,
    cognitiveModelVersion: COGNITIVE_MODEL_VERSION,
    // Required by AgentPayload base type
    date: date,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hourlySwitches,
    ...(observedTabs ? { tabSwitches: tabEvents.length, hourlyTabSwitches } : {}),
    totalTimeMs: totalDuration,
    categoryBreakdown: desktopCategoryBreakdown, // Use shared calculated breakdown (ENG-15)
  };

  // ── Push into offline sync queue (fires Firestore write when online) ──────
  syncEngine.push(userId, date, deviceId, payload);

  // Queue first: if enqueue fails, do not advance the local snapshot watermark.
  // ── Persist computed metrics to SQLite daily_metrics table ────────────────
  store.upsertDailyMetrics({
    date,
    cognitiveDebt:       report.cognitiveDebt,
    cognitiveLoadPct:    report.cognitiveLoadPct,
    wmCapacityRemaining: report.wmCapacityRemaining,
    residueAtEOD:        report.residueAtEOD,
    totalSwitches,
    totalTimeMs: totalDuration,
    hourlySwitches: JSON.stringify(hourlySwitches),
    tabSwitches: observedTabs ? tabEvents.length : null,
    hourlyTabSwitches: observedTabs ? JSON.stringify(hourlyTabSwitches) : null,
    totalFocusedTime,
    switchVelocityPeak,
    peakLoadHour:        report.peakLoadHour,
    hourlyLoad:          JSON.stringify(report.hourlyDebt),
    categoryBreakdown:   JSON.stringify(categoryBreakdown),
  });

  // ── Push live stats update to the tray popover ────────────────────────────
  if (publishStats) {
    publishStats({
      // HIGH-7 FIX: was hardcoded `isTracking: true`. The tracker can be
      // paused by the user at any time; hardcoding true caused the pause
      // button to reappear after every hourly batch even when stopped.
      isTracking:          tracker?.isRunning() ?? false,
      cognitiveLoadPct:    report.cognitiveLoadPct,
      totalSwitches,
      wmCapacityRemaining: report.wmCapacityRemaining,
      syncStatus:          syncEngine.getQueueStatus(),
    });
  }


  console.log(
    `[batch] ${date}: load=${report.cognitiveLoadPct}% switches=${totalSwitches} ` +
    `wm=${report.wmCapacityRemaining}% pushed to sync queue`,
  );
  return true;
}

/** Persist synchronously before attempting the network. Retirement can call
 * persistBatch alone and leave its owned outbox for the next login. */
export async function processBatch(
  store: SQLiteStore,
  syncEngine: SyncEngine,
  userId: string,
  deviceId: string,
  publishStats?: ((stats: TrayStats) => void) | null,
  tracker?: ActiveWindowTracker | null,
  date = getTodayDateString(),
): Promise<void> {
  if (persistBatch(store, syncEngine, userId, deviceId, publishStats, tracker, date)) {
    await syncEngine.flush();
  }
}

/** Snapshot every changed local date before any network wait, including a late
 * previous-day span. The tray displays today only, never a historical batch. */
export function persistDirtyBatches(
  store: SQLiteStore,
  syncEngine: SyncEngine,
  userId: string,
  deviceId: string,
  publishStats?: (stats: TrayStats) => void,
  tracker?: ActiveWindowTracker,
): void {
  const today = getTodayDateString();
  for (const date of store.getUnprocessedEventDates()) {
    persistBatch(store, syncEngine, userId, deviceId, date === today ? publishStats : undefined, tracker, date);
  }
}
