/**
 * logProtocolSession.ts
 *
 * Callable Cloud Function — client calls this when:
 *   1. User taps Play on a Sanctuary protocol (status: 'STARTED')
 *   2. Protocol timer completes naturally    (status: 'COMPLETED')
 *   3. User exits early                      (status: 'ABANDONED')
 *
 * Writes to: /users/{uid}/protocol_sessions/{sessionId}
 *
 * Also atomically appends to the parent session's server-owned protocolBreakEvents so
 * that the Recovery Coefficient chart reflects protocol completions
 * alongside idle-gap breaks detected by batchProcessor.ts.
 */

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import type { BreakEvent } from '@cognitrack/shared';

interface LogProtocolSessionRequest {
  protocol_id:            string;
  protocol_name:          string;
  status:                 'STARTED' | 'COMPLETED' | 'ABANDONED';
  duration_completed_sec: number;   // seconds actually spent (< full duration if abandoned)
  debt_before:            number;   // cognitive debt % at tap time — client sends this
  date:                   string;   // YYYY-MM-DD
  /** Optional installation provenance, not a destination for protocol writes. */
  device_id?: string;
}

export const logProtocolSession = onCall(
  { region: 'us-central1', enforceAppCheck: true },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'Must be signed in.');

    const data = request.data as LogProtocolSessionRequest;

    if (!data || typeof data.protocol_id !== 'string' || !data.protocol_id.trim() ||
        typeof data.protocol_name !== 'string' ||
        !['STARTED', 'COMPLETED', 'ABANDONED'].includes(data.status) ||
        typeof data.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.date) ||
        !Number.isFinite(Date.parse(data.date)) ||
        new Date(Date.parse(data.date)).toISOString().slice(0, 10) !== data.date ||
        !Number.isFinite(data.duration_completed_sec) || data.duration_completed_sec < 0 ||
        data.duration_completed_sec > 86400 ||
        !Number.isFinite(data.debt_before) || data.debt_before < 0 || data.debt_before > 100 ||
        (data.device_id !== undefined && (typeof data.device_id !== 'string' || !data.device_id.trim()))) {
      throw new HttpsError('invalid-argument', 'Invalid protocol session fields.');
    }

    const db = getFirestore();
    const now = new Date().toISOString();
    const durationMinutes = Math.round(data.duration_completed_sec / 60);

    // ── Write protocol session record ────────────────────────────────────────
    const sessionRef = db
      .collection('users').doc(uid)
      .collection('protocol_sessions')
      .doc(); // auto-ID

    const batch = db.batch();
    batch.set(sessionRef, {
      protocol_id:            data.protocol_id,
      protocol_name:          data.protocol_name,
      status:                 data.status,
      duration_completed_sec: data.duration_completed_sec,
      debt_before:            data.debt_before,
      date:                   data.date,
      created_at:             now,
      ...(data.device_id ? { device_id: data.device_id } : {}),
    });

    // ── If COMPLETED, also inject a BreakEvent into today's session doc ──────
    // This ensures the Recovery Coefficient chart reflects protocol completions
    // alongside idle-gap breaks from batchProcessor.
    if (data.status === 'COMPLETED' && data.duration_completed_sec >= 240) {
      // Estimate debt_after: structured protocols typically reduce load 8–15%
      // The pre-existing heuristic estimates a 10-point drop; it is not
      // a physiological measurement. Device syncs do not overwrite it.
      const estimatedDebtAfter = Math.max(0, data.debt_before - 10);
      const ptsRecovered       = data.debt_before - estimatedDebtAfter;
      const efficiencyPct      = data.debt_before === 0
        ? 0
        : Math.round((ptsRecovered / data.debt_before) * 100);

      const breakEvent: BreakEvent = {
        start_time:       new Date(Date.parse(now) - data.duration_completed_sec * 1000).toISOString(),
        end_time:         now,
        activity_type:    'STRUCTURED',
        duration_minutes: durationMinutes,
        debt_before:      data.debt_before,
        debt_after:       estimatedDebtAfter,
        pts_recovered:    ptsRecovered,
        efficiency_pct:   efficiencyPct,
      };

      // Server-owned, durable event array. Phone uploads replace their own
      // snapshots only. Keeping protocol data outside both mirrors prevents
      // a device switch or a later sync from deleting a completed protocol.
      const dayRef = db.collection('users').doc(uid).collection('sessions').doc(data.date);
      batch.set(dayRef, {
        userId: uid,
        date: data.date,
        protocolBreakEvents: FieldValue.arrayUnion(breakEvent),
      }, { merge: true });
    }

    await batch.commit();
    return { success: true, session_id: sessionRef.id };
  }
);