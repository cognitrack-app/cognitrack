/**
 * Atomic read-model refresh. Trigger snapshots may arrive late, duplicated or
 * out of order: only the current transaction snapshot supplies metric inputs.
 * The old date-only cache could silently replace current history/config with
 * stale/incomplete values; this bounded transaction reads the seven exact
 * previous calendar days instead.
 */
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { isDeepStrictEqual } from 'node:util';
import { resolveProtocolBreakEvents } from '@cognitrack/shared';
import type { SessionDocument, UserConfig } from '@cognitrack/shared';
import { computeDerivedDayMetrics } from './derivations';
import { previousDate, summarizeDay } from './daySources';

function validDate(date: string): boolean {
  const ms = Date.parse(date);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(ms) &&
    new Date(ms).toISOString().slice(0, 10) === date;
}

export function defaultConfig(uid: string): UserConfig {
  const now = new Date().toISOString();
  return {
    display_id: uid.slice(0, 8).toUpperCase(), onboarding_complete: false,
    permissions_granted: [], cognitive_debt_critical_threshold: 70,
    switch_baseline: 40, switch_critical_threshold: 80, sleep_target_hours: 7.5,
    wake_hour: 7, created_at: now, last_calibrated_at: now,
  };
}

/** Shared by the trigger, scheduled backfill and emulator tests. */
export async function recomputeDerivedDay(
  db: FirebaseFirestore.Firestore, uid: string, date: string,
  previous?: SessionDocument, eventAfter?: SessionDocument,
): Promise<void> {
  if (!validDate(date)) return;
  const user = db.collection('users').doc(uid);
  const sessions = user.collection('sessions');
  const sessionRef = sessions.doc(date);
  const derivedRef = user.collection('derived').doc(date);
  const configRef = user.collection('config').doc('preferences');
  const historyRefs = Array.from({ length: 7 }, (_, i) => sessions.doc(previousDate(date, i + 1)));

  await db.runTransaction(async tx => {
    const current = await tx.get(sessionRef);
    if (!current.exists) return;
    const raw = current.data() as SessionDocument;
    if (raw.date !== date) return;
    const [configSnap, ...history] = await tx.getAll(configRef, ...historyRefs);
    const config = { ...defaultConfig(uid), ...configSnap?.data() } as UserConfig;
    const last7 = history.flatMap(snap => {
      const row = snap.data() as SessionDocument | undefined;
      return row?.date === snap.id ? [row] : [];
    });

    // Migration of durable structured events is the only use of old event
    // snapshots. Never use them as current phone or desktop metrics.
    raw.protocolBreakEvents = resolveProtocolBreakEvents(
      { ...raw, protocolBreakEvents: resolveProtocolBreakEvents(raw, previous) },
      eventAfter,
    );

    const summary = summarizeDay(raw);
    const merged = {
      protocolBreakEvents: raw.protocolBreakEvents,
      combinedLoad: summary.combinedLoad,
      dualFragmentation: summary.highLoadOverlapHours,
      phoneHighLoadOverlapHours: summary.highLoadOverlapHours,
      phoneTotalSwitches: summary.phoneSwitches,
      desktopTotalSwitches: summary.desktopSwitches,
      combinedSwitchesTotal: summary.phoneSwitches + summary.desktopSwitches,
      combinedSwitchVelocityPeak: summary.peakVelocity,
      combinedHourlyLoad: summary.hourlyLoad,
      devicesProcessed: summary.sources.length,
      devicesSkipped: summary.invalidDesktopIds.length,
      mergeErrors: summary.invalidDesktopIds.map(deviceId => ({ deviceId, error: 'invalid desktop payload' })),
    };
    // Update only on change. A callback caused by this server write cannot
    // create an endless write/trigger loop. Keep unrelated source fields intact.
    const persisted = current.data()!;
    if (Object.entries(merged).some(([key, value]) => !isDeepStrictEqual(persisted[key], value))) {
      tx.update(sessionRef, { ...merged, lastMergeRun: FieldValue.serverTimestamp() });
    }

    // One transaction writes both the summary and derived data. A concurrent
    // source/config/history change causes Firestore to retry from fresh reads.
    const derived = computeDerivedDayMetrics(raw, last7, config);
    tx.set(derivedRef, {
      ...derived,
      source_revision: current.updateTime!,
      mergeErrors: merged.mergeErrors,
    });
  });
}

export const mergeAgentData = onDocumentWritten(
  { document: 'users/{uid}/sessions/{date}', region: 'us-central1', retry: true },
  async event => {
    if (!event.data?.after.exists) return;
    await recomputeDerivedDay(
      getFirestore(), event.params.uid, event.params.date,
      event.data.before.data() as SessionDocument | undefined,
      event.data.after.data() as SessionDocument | undefined,
    );
  },
);
