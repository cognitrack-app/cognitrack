/* Requires local auth, firestore AND functions emulators, compiled functions. */
const assert = require('node:assert/strict');
const { initializeApp } = require('firebase/app');
const { getAuth, connectAuthEmulator, signInAnonymously } = require('firebase/auth');
const { initializeFirestore, connectFirestoreEmulator, doc, setDoc, getDocFromServer, terminate } = require('firebase/firestore');
const { setTimeout: sleep } = require('node:timers/promises');
const host = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!host?.startsWith('127.0.0.1:') || !authHost?.startsWith('127.0.0.1:')) throw new Error('Local emulators required');
const bins = (value) => Array.from({ length: 24 }, (_, i) => i === 9 ? value : 0);
const payload = (date, deviceId, platform, n, load) => ({
  date, deviceId, platform, schemaVersion: 2, timezone: 'Europe/Copenhagen', lastUpdated: date + 'T09:00:00Z',
  hourlySwitches: bins(n), hourlyLoad: bins(load), totalSwitches: n, totalTimeMs: 3600000,
  cognitiveLoadPct: load, cognitiveDebt: 20, wmCapacityRemaining: 80, residueAtEOD: 0.1,
  switchVelocityPeak: n / 5, peakLoadHour: 9, break_events: [],
  categoryBreakdown: { productive: 40, tools: 10, entertainment: 20, social: 20, passiveWaste: 10 },
  ...(platform === 'android' ? { totalScreenTime: 1, totalPickups: 1 } : { totalFocusedTime: 1 }),
});
(async () => {
  const app = initializeApp({ projectId: 'demo-cognitrack', apiKey: 'synthetic-only' });
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
  const { user } = await signInAnonymously(auth);
  const db = initializeFirestore(app, { experimentalForceLongPolling: true });
  connectFirestoreEmulator(db, '127.0.0.1', Number(host.split(':')[1]));
  const uid = user.uid;
  const waitFor = async (date, count) => {
    const ref = doc(db, 'users', uid, 'derived', date);
    const deadline = Date.now() + 45000;
    let last;
    do {
      last = (await getDocFromServer(ref)).data();
      if (last?.context_switches_count_today === count && last?.formula_version === '4a.1') return last;
      await sleep(350);
    } while (Date.now() < deadline);
    throw new Error('Trigger did not converge: ' + JSON.stringify(last));
  };
  for (const [date, firstPhone] of [['2026-12-21', true], ['2026-12-22', false]]) {
    const phone = payload(date, 'phone-A', 'android', 3, 40);
    const desktop = payload(date, 'mac-A', 'darwin', 10, 80);
    const ref = doc(db, 'users', uid, 'sessions', date);
    const phoneWrite = () => setDoc(ref, { userId: uid, date, phoneMetrics: phone, phoneMetricsByDevice: { 'phone-A': phone } }, { merge: true });
    const desktopWrite = () => setDoc(ref, { userId: uid, date, desktopSessions: { 'mac-A': desktop } }, { merge: true });
    await (firstPhone ? phoneWrite() : desktopWrite());
    const first = await waitFor(date, firstPhone ? 3 : 10);
    assert.equal(first.cognitive_debt_score_pct, firstPhone ? 40 : 80);
    await (firstPhone ? desktopWrite() : phoneWrite());
    const both = await waitFor(date, 13);
    assert.equal(both.cognitive_debt_score_pct, 58);
    assert.deepEqual(both.context_switches_velocity_hourly, bins(13));
    assert.deepEqual(both.combined_hourly_load, bins(58));
    assert.equal(both.focus_blocks_duration_minutes_today, 84);
    assert.equal(both.recovery_duration_minutes_today, 0);
    const root = (await getDocFromServer(ref)).data();
    assert.equal(root.combinedSwitchesTotal, 13);
    const updatedPhone = { ...phone, totalSwitches: 5, hourlySwitches: bins(5), lastUpdated: date + 'T10:00:00Z' };
    await setDoc(ref, { phoneMetrics: updatedPhone, phoneMetricsByDevice: { 'phone-A': updatedPhone } }, { merge: true });
    const updated = await waitFor(date, 15);
    assert.deepEqual(updated.context_switches_velocity_hourly, bins(15));
    assert.equal(updated.focus_blocks_duration_minutes_today, 84);
    console.log('PASS actual trigger: ' + (firstPhone ? 'phone' : 'desktop') + '-first, then both');
  }
  await terminate(db);
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
