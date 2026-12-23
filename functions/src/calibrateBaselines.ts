/**
 * calibrateBaselines.ts
 *
 * Scheduled: daily at 03:30 CEST.
 *
 * After a user has 7 or more session documents, compute personalized
 * thresholds from their actual usage data and update UserConfig.
 *
 * Calibrated fields:
 *   switch_baseline         — trimmed mean of observed switching-active hourly counts
 *   switch_critical_threshold  — twice baseline, capped at 120 unless baseline is higher
 *   cognitive_debt_critical_threshold — 75th percentile of their debt scores
 *
 * Skips users who have fewer than 7 comparable observed switching days or were calibrated < 6 days ago.
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import type { SessionDocument, UserConfig } from '@cognitrack/shared';
import { calibratedThresholds, summarizeDay } from './daySources';

export const calibrateBaselines = onSchedule(
  { schedule: '30 3 * * *', timeZone: 'Europe/Copenhagen', region: 'us-central1' },
  async () => {
    const db = getFirestore();
    const usersSnap = await db.collection('users').get();

    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;
      const configRef = db.collection('users').doc(uid)
        .collection('config').doc('preferences');

      const configSnap = await configRef.get();
      if (!configSnap.exists) continue;

      const config = configSnap.data() as UserConfig;

      // Skip if calibrated recently
      const lastCal = new Date(config.last_calibrated_at).getTime();
      if (Date.now() - lastCal < 6 * 24 * 60 * 60 * 1000) continue;

      // Fetch last 14 sessions for stable calibration
      const sessionsSnap = await db
        .collection('users').doc(uid)
        .collection('sessions')
        .orderBy('date', 'desc')
        .limit(14)
        .get();

      if (sessionsSnap.size < 7) continue;

      const summaries = sessionsSnap.docs
        .filter(d => d.data().date === d.id)
        .map(d => summarizeDay(d.data() as SessionDocument));
      const thresholds = calibratedThresholds(summaries);
      if (!thresholds) continue;
      const updates = { ...thresholds, last_calibrated_at: new Date().toISOString() };
      await configRef.update(updates);
      console.log(
        `✅ Calibrated uid=${uid}: ` +
        `switchBaseline=${updates.switch_baseline}, ` +
        `critThreshold=${updates.switch_critical_threshold}, ` +
        `debtCritical=${updates.cognitive_debt_critical_threshold}`
      );
    }
  }
);