/* Requires local auth, firestore AND functions emulators, compiled functions. */
const assert = require('node:assert/strict');
const { initializeApp } = require('firebase/app');
const { getAuth, connectAuthEmulator, signInAnonymously } = require('firebase/auth');
const { initializeFirestore, connectFirestoreEmulator, doc, setDoc, getDocFromServer, terminate, serverTimestamp, Timestamp } = require('firebase/firestore');
const { setTimeout: sleep } = require('node:timers/promises');
const host = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!host?.startsWith('127.0.0.1:') || !authHost?.startsWith('127.0.0.1:')) throw new Error('Local emulators required');
const bins = (value) => Array.from({ length: 24 }, (_, i) => i === 9 ? value : 0);
const payload = (date, deviceId, platform, n, load) => ({
  date, deviceId, platform, schemaVersion: 2, cognitiveModelVersion: '4c.1', timezone: 'Europe/Copenhagen', lastUpdated: date + 'T09:00:00Z',
  hourlySwitches: bins(n), hourlyLoad: bins(load), totalSwitches: n, totalTimeMs: 3600000,
  cognitiveLoadPct: load, cognitiveDebt: 20, wmCapacityRemaining: 80, residueAtEOD: 0.1,
  switchVelocityPeak: n / 5, peakLoadHour: 9, break_events: [],
  categoryBreakdown: { productive: 40, tools: 10, entertainment: 20, social: 20, passiveWaste: 10 },
  ...(platform === 'android' ? { totalScreenTime: 1, totalPickups: 1 } : { totalFocusedTime: 1, tabSwitches: 2, hourlyTabSwitches: bins(2) }),
});
(async () => {
  const app = initializeApp({ projectId: 'demo-cognitrack', apiKey: 'synthetic-only' });
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
  const { user } = await signInAnonymously(auth);
  const db = initializeFirestore(app, { experimentalForceLongPolling: true });
  connectFirestoreEmulator(db, '127.0.0.1', Number(host.split(':')[1]));
  const uid = user.uid;
  const waitFor = async (date, count, extra = () => true) => {
    const ref = doc(db, 'users', uid, 'derived', date);
    const deadline = Date.now() + 45000;
    let last;
    do {
      last = (await getDocFromServer(ref)).data();
      if (last?.context_switches_count_today === count && last?.formula_version === '4b.1' && last?.metric_model_revision === '4c.1' && extra(last)) return last;
      await sleep(350);
    } while (Date.now() < deadline);
    throw new Error('Trigger did not converge: ' + JSON.stringify(last));
  };
  const dayAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const oldDate = dayAgo(2), laterDate = dayAgo(1);
  for (const [date, firstPhone] of [[oldDate, true], [laterDate, false]]) {
    const phone = payload(date, 'phone-A', 'android', 3, 40);
    const desktop = payload(date, 'mac-A', 'darwin', 10, 80);
    const ref = doc(db, 'users', uid, 'sessions', date);
    const phoneWrite = () => setDoc(ref, { userId: uid, date, phoneMetrics: phone, phoneMetricsByDevice: { 'phone-A': phone }, updatedAt: serverTimestamp() }, { merge: true });
    const desktopWrite = () => setDoc(ref, { userId: uid, date, desktopSessions: { 'mac-A': desktop }, updatedAt: serverTimestamp() }, { merge: true });
    await (firstPhone ? phoneWrite() : desktopWrite());
    const first = await waitFor(date, firstPhone ? 3 : 10);
    assert.equal(first.cognitive_debt_score_pct, firstPhone ? 40 : 80);
    assert.equal(first.cognitive_debt_points_absolute, 20);
    assert.equal(first.focus_blocks_duration_minutes_today, firstPhone ? 30 : 60);
    await (firstPhone ? desktopWrite() : phoneWrite());
    const both = await waitFor(date, 13);
    assert.equal(both.cognitive_debt_score_pct, 58);
    assert.equal(both.history_daily.length, 30);
    assert.equal(both.history_daily.at(-1).load_pct, 58);
    assert.equal(both.history_daily[0].load_pct, null);
    assert.ok(Date.parse(both.source_received_at) > 0);
    const { parseDerivedTrayMetrics } = require('../packages/shared/dist');
    assert.equal(parseDerivedTrayMetrics(both, date).loadPct, 58);
    assert.deepEqual(both.context_switches_velocity_hourly, bins(13));
    assert.deepEqual(both.combined_hourly_load, bins(58));
    // Phone productive + tools: 60 * (0.40 + 0.10) = 30 device-min;
    // desktop's already focused hour contributes 60 device-min.
    assert.equal(both.focus_blocks_duration_minutes_today, 90);
    assert.deepEqual(both.source_coverage.agent_model_versions, ['4c.1']);
    assert.equal(both.source_coverage.observed_desktop_tab_switches, 2);
    assert.equal(both.source_coverage.desktop_tab_counts_complete, true);
    assert.equal(both.context_switches_volatility_level, 'NORMAL');
    assert.equal(both.recovery_coefficient_by_period.noon, null);
    assert.equal(both.recovery_duration_minutes_today, 0);
    const root = (await getDocFromServer(ref)).data();
    assert.equal(root.combinedSwitchesTotal, 13);
    const updatedPhone = { ...phone, totalSwitches: 5, hourlySwitches: bins(5), lastUpdated: date + 'T10:00:00Z' };
    await setDoc(ref, { phoneMetrics: updatedPhone, phoneMetricsByDevice: { 'phone-A': updatedPhone } }, { merge: true });
    const updated = await waitFor(date, 15);
    assert.deepEqual(updated.context_switches_velocity_hourly, bins(15));
    assert.equal(updated.focus_blocks_duration_minutes_today, 90);
    console.log('PASS actual trigger: ' + (firstPhone ? 'phone' : 'desktop') + '-first, then both');
  }
  const oldRef = doc(db, 'users', uid, 'sessions', oldDate);
  const old = payload(oldDate, 'phone-A', 'android', 5, 0);
  await assert.rejects(() => setDoc(oldRef, { updatedAt: Timestamp.fromMillis(0) }, { merge: true }));
  await setDoc(oldRef, { phoneMetrics: old, phoneMetricsByDevice: { 'phone-A': old }, updatedAt: serverTimestamp() }, { merge: true });
  const changed = await waitFor(oldDate, 15, value => value.cognitive_debt_score_pct !== 58);
  const later = await waitFor(laterDate, 15, value =>
    value.history_daily.at(-2).load_pct === changed.cognitive_debt_score_pct);
  assert.deepEqual(later.heatmap_weekly.at(-1).hourly_load, changed.combined_hourly_load);
  assert.equal((await getDocFromServer(doc(db, 'users', uid, 'derived', dayAgo(0)))).exists(), false);
  await setDoc(doc(db, 'users', uid, 'config', 'preferences'), { switch_critical_threshold: 123 }, { merge: true });
  for (const date of [oldDate, laterDate]) {
    await waitFor(date, 15, value => value.context_switches_critical_threshold === 123);
  }
  console.log('PASS actual triggers: late historical source, no future day, server receipt policy, preference refresh');
  await terminate(db);
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
