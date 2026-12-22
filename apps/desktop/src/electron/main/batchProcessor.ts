import { calculateCognitiveDebt, calculateCategoryPercentages, SYNC_PAYLOAD_SCHEMA_VERSION, FIVE_MIN_MS } from '@cognitrack/shared';
import type { AppEvent, DesktopSyncPayload, CategoryBreakdown, DesktopCategoryBreakdown } from '@cognitrack/shared';
import type { TrayStats } from '../preload/index';
import type { SQLiteStore } from './sqliteStore';
import type { SyncEngine } from '@cognitrack/sync-engine';
import type { ActiveWindowTracker } from './activeWindowTracker';
import { getTodayDateString } from './utils';
import { extractBreakEvents } from './breakExtractor';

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
  const rawEvents: AppEvent[] = store.getEventsForDate(date);

  if (rawEvents.length === 0) {
    console.log(`[batch] No events for ${date}, skipping`);
    return false;
  }

  // ── Run the shared cognitive state machine ─────────────────────────────────────
  const report = calculateCognitiveDebt(rawEvents);

  // ── Compute category breakdown (total durationMs per category) ────────────
  const durationByCategory: Record<string, number> = {};
  let totalFocusedMs = 0;

  for (const e of rawEvents) {
    if (e.eventType !== 'switch') continue;
    durationByCategory[e.category] = (durationByCategory[e.category] ?? 0) + e.durationMs;
    if (e.category === 'productive' || e.category === 'tools') {
      totalFocusedMs += e.durationMs;
    }
  }

  const totalDuration = Object.values(durationByCategory).reduce((a, b) => a + b, 0) || 1;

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

  const switchEvents     = rawEvents.filter(e => e.eventType === 'switch');
  const totalSwitches    = switchEvents.length;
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

  // ── Extract break events from idle markers in today's event stream ────────
  const break_events = extractBreakEvents(rawEvents, report.hourlyDebt);

  // ── Validate break_events structure ────────────────────────────────────────
  // F-11 FIX: Ensure break_events array is valid and log if unexpectedly empty
  // when idle events exist (indicating a gap in break extraction logic).
  const hasIdleEvents = rawEvents.some(e => e.eventType === 'idle');
  if (hasIdleEvents && break_events.length === 0) {
    console.warn(`[batch] ${date}: Idle events present but no break_events extracted — check extractBreakEvents logic`);
  }
  for (const brk of break_events) {
    if (!brk.start_time || !brk.end_time || typeof brk.duration_minutes !== 'number' || brk.duration_minutes <= 0) {
      console.error(`[batch] ${date}: Invalid break_event detected:`, brk);
    }
  }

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
    // Required by AgentPayload base type
    date: date,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hourlySwitches: Array(24).fill(0), // Will be populated from switch events
    totalTimeMs: totalSwitches * 300000, // Rough estimate: 5 min per switch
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
