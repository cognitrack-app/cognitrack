/**
 * Atomic read-model refresh. Trigger snapshots may arrive late, duplicated or
 * out of order: only the current transaction snapshot supplies metric inputs.
 * The old date-only cache could silently replace current history/config with
 * stale/incomplete values; this bounded transaction reads the 29 exact
 * previous calendar days instead.
 */
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { getFirestore, FieldValue, FieldPath, Timestamp } from 'firebase-admin/firestore';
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
  const historyRefs = Array.from({ length: 29 }, (_, i) => sessions.doc(previousDate(date, i + 1)));

  await db.runTransaction(async tx => {
    const current = await tx.get(sessionRef);
    if (!current.exists) return;
    const raw = current.data() as SessionDocument;
    if (raw.date !== date) return;
    const [configSnap, ...history] = await tx.getAll(configRef, ...historyRefs);
    const config = { ...defaultConfig(uid), ...configSnap?.data() } as UserConfig;
    const priorDays = history.flatMap(snap => {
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
    // updatedAt is written using a server timestamp by the agent writers.
    // Never use a device-provided lastUpdated or the read-model's own write time.
    const receipt = persisted.updatedAt instanceof Timestamp ? persisted.updatedAt.toDate().toISOString() : null;
    const derived = computeDerivedDayMetrics(raw, priorDays, config, receipt);
    tx.set(derivedRef, {
      ...derived,
      source_revision: current.updateTime!,
      mergeErrors: merged.mergeErrors,
    });
  });
}

const sourceKeys = ['phoneMetrics', 'phoneMetricsByDevice', 'desktopSessions',
  'protocolBreakEvents', 'carryover_debt_pts', 'carryover_residue', 'updatedAt'] as const;

export function sourceInputsChanged(before: SessionDocument | undefined, after: SessionDocument | undefined): boolean {
  if (!before || !after) return true;
  return sourceKeys.some(key => !isDeepStrictEqual(
    (before as unknown as Record<string, unknown>)[key],
    (after as unknown as Record<string, unknown>)[key]));
}

/** Only existing later sessions in the 29-day dependent window are rebuilt.
 * Normal same-day uploads do not fan out into uncreated future documents. */
export async function refreshDependentDays(db: FirebaseFirestore.Firestore, uid: string, date: string): Promise<void> {
  if (!validDate(date)) return;
  const sessions = db.collection('users').doc(uid).collection('sessions');
  const later = await sessions.orderBy(FieldPath.documentId()).startAfter(date)
    .endAt(previousDate(date, -29)).get();
  for (const row of later.docs) await recomputeDerivedDay(db, uid, row.id);
}

export const mergeAgentData = onDocumentWritten(
  { document: 'users/{uid}/sessions/{date}', region: 'us-central1', retry: true },
  async event => {
    const before = event.data?.before.data() as SessionDocument | undefined;
    const after = event.data?.after.data() as SessionDocument | undefined;
    if (!sourceInputsChanged(before, after)) return; // server-only follow-up
    const db = getFirestore();
    if (after) await recomputeDerivedDay(db, event.params.uid, event.params.date, before, after);
    else if (validDate(event.params.date)) {
      // Only remove a derived document if its source is still absent.
      const user = db.collection('users').doc(event.params.uid);
      await db.runTransaction(async tx => {
        if (!(await tx.get(user.collection('sessions').doc(event.params.date))).exists) {
          tx.delete(user.collection('derived').doc(event.params.date));
        }
      });
    }
    await refreshDependentDays(db, event.params.uid, event.params.date);
  },
);

/** Settings are inputs for every existing day in the latest reporting window. */
export const refreshDerivedOnPreferences = onDocumentWritten(
  { document: 'users/{uid}/config/preferences', region: 'us-central1', retry: true },
  async event => {
    const keys = ['cognitive_debt_critical_threshold', 'switch_baseline', 'switch_critical_threshold', 'sleep_target_hours'];
    const before = event.data?.before.data(), after = event.data?.after.data();
    if (!keys.some(k => !isDeepStrictEqual(before?.[k], after?.[k]))) return;
    const db = getFirestore();
    // UTC date plus one day covers users east of UTC. No unbounded scan
    // and no descending document-key scan (unsupported in some emulators).
    const utcDate = new Date(event.time).toISOString().slice(0, 10);
    const latest = await db.collection('users').doc(event.params.uid).collection('sessions')
      .orderBy(FieldPath.documentId()).startAt(previousDate(utcDate, 29))
      .endAt(previousDate(utcDate, -1)).get();
    for (const row of latest.docs) await recomputeDerivedDay(db, event.params.uid, row.id);
  },
);
