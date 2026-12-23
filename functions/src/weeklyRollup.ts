/**
 * weeklyRollup.ts
 *
 * Scheduled: every Monday at 03:00 CEST.
 *
 * For every user:
 *  1. Fetches the last 7 sessions.
 *  2. Computes an enriched WeeklyReport (extends the original avgCombinedLoad
 *     and avgFragmentation with all new metrics).
 *  3. Writes to /users/{uid}/weeklyReports/{weekId}.
 *
 * Also backfills any /derived/{date} documents that may have been missed
 * during the week (e.g. the user only had phone data for some days).
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import type {
  SessionDocument,
  UserConfig,
  WeeklyReport,
} from '@cognitrack/shared';
import { resolveSessionBreakEvents } from '@cognitrack/shared';
import { defaultConfig, recomputeDerivedDay } from './merge';
import { calibratedThresholds, previousDate, recordedBreakMinutes, summarizeDay } from './daySources';
import { invalidateDerivedCache } from './cache';

export const weeklyRollup = onSchedule(
  { schedule: '0 3 * * 1', timeZone: 'Europe/Copenhagen', region: 'us-central1' },
  async () => {
    const db = getFirestore();

    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const part = (type: string) => dateParts.find(p => p.type === type)!.value;
    const date = `${part('year')}-${part('month')}-${part('day')}`;
    const weekDates = Array.from({ length: 7 }, (_, i) => previousDate(date, i + 1));
    const weekId = `week-${weekDates[6]}-to-${weekDates[0]}`;

    const usersSnap = await db.collection('users').get();

    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;

      // CLOUD-05 FIX: Wrap per-user processing in try/catch so one bad user
      // document (missing field, Firestore permission error, etc.) cannot
      // abort the entire function and leave all subsequent users with no
      // weekly report. Errors are logged per-user and processing continues.
      try {
        // Fetch user config
        const configSnap = await db
          .collection('users').doc(uid)
          .collection('config').doc('preferences')
          .get();
        const config = { ...defaultConfig(uid), ...configSnap.data() } as UserConfig;

        // Fetch session documents for the week
        const sessionDocs = await Promise.all(
          weekDates.map(date =>
            db.collection('users').doc(uid)
              .collection('sessions').doc(date).get()
          )
        );

        const validSessions: SessionDocument[] = sessionDocs
          .filter(d => d.exists && d.data()?.date === d.id)
          .map(d => d.data() as SessionDocument);
        if (!validSessions.length) continue;

        // Use the exact same transactional refresh as the live trigger.
        for (const session of validSessions) {
          await recomputeDerivedDay(db, uid, session.date);
        }
        const allSummaries = validSessions.map(summarizeDay);
        const summaries = allSummaries.filter(s => s.sources.length > 0);
        const recoveryDays = allSummaries.flatMap(s => {
          const events = resolveSessionBreakEvents(s.session);
          return s.sources.length || events.length ? [recordedBreakMinutes(events)] : [];
        });
        if (!summaries.length && !recoveryDays.length) continue;

        // ENG-11: Invalidate cache after backfilling derived docs
        await invalidateDerivedCache(uid);

        // ──────────────────────────────────────────────────────────────────────────
        // Build enriched WeeklyReport
        // ──────────────────────────────────────────────────────────────────────────
        const avg = (arr: number[]): number =>
          arr.length === 0 ? 0 : Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);

        const combinedLoads = summaries.map(s => s.combinedLoad);
        const frags = summaries.filter(s => s.hourlyZone && s.p && s.desktops.length).map(s => s.highLoadOverlapHours);
        const debts = summaries.map(s => s.debtPoints);
        const residues = summaries.map(s => Math.round(s.residue * 100));
        const focusMinutes = summaries.map(s => s.focusMinutes);


        // Peak debt day
        let peakDebtIdx = 0;
        combinedLoads.forEach((v, i) => { if (v > (combinedLoads[peakDebtIdx] ?? 0)) peakDebtIdx = i; });

        // Use measured counts only; unknown legacy hourly bins contribute no
        // fabricated breaches. Report coverage separately below.
        const totalBreaches = summaries.reduce((sum, s) =>
          sum + s.hourlySwitches.filter(v => v > (config.switch_critical_threshold ?? 80)).length, 0);

        const report: WeeklyReport = {
          week_id: weekId,
          avg_combined_load: avg(combinedLoads),
          avg_fragmentation: avg(frags),
          avg_cognitive_debt: avg(debts),
          avg_attention_residue: avg(residues),
          avg_focus_minutes: avg(focusMinutes),
          avg_recovery_minutes: avg(recoveryDays),
          peak_debt_day: summaries[peakDebtIdx]?.session.date ?? weekDates[0]!,
          peak_debt_value: combinedLoads[peakDebtIdx] ?? 0,
          total_breaches: totalBreaches,
          computed_at: new Date().toISOString(),
        };

        await db.collection('users').doc(uid)
          .collection('weeklyReports').doc(weekId)
          .set({
            ...report,
            formula_version: '4a.1',
            observed_days: summaries.length,
            recovery_days: recoveryDays.length,
            hourly_switch_days: summaries.filter(s => s.hourlySwitches.length === 24).length,
            high_load_overlap_days: frags.length,
          }, { merge: true });

        console.log(
          `✅ Weekly rollup for uid=${uid} week=${weekId}: ` +
          `avgLoad=${report.avg_combined_load}%, ` +
          `avgFrag=${report.avg_fragmentation}, ` +
          `peakDay=${report.peak_debt_day}`
        );

        // ──────────────────────────────────────────────────────────────────────────────
        // Auto-trigger calibration if 7+ sessions exist and calibration
        // has never run (last_calibrated_at equals created_at) OR it has
        // been > 6 days since the last calibration run.
        // This replaces the manual-only flow and ensures every user
        // gets personalized thresholds after their first week.
        // ──────────────────────────────────────────────────────────────────────────────
        const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000;
        const lastCal = new Date(config.last_calibrated_at).getTime();
        const needsCalibration =
          (config.last_calibrated_at === config.created_at ||
            Date.now() - lastCal >= SIX_DAYS_MS) &&
          summaries.length >= 7;

        const thresholds = needsCalibration ? calibratedThresholds(summaries) : null;
        if (thresholds && configSnap.exists) {
          await configSnap.ref.update({ ...thresholds, last_calibrated_at: new Date().toISOString() });
          console.log(`✅ Auto-calibrated uid=${uid}`);
        }
      } catch (userErr) {
        // CLOUD-05 FIX: Isolate per-user errors so one failing user cannot abort
        // the entire weekly rollup and leave all subsequent users with no report.
        console.error(`❌ weeklyRollup failed for uid=${uid}: ${userErr}`);
      }
    }
  }
);