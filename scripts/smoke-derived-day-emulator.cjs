/* Compile functions first. Local demo-cognitrack only. */
const assert = require('node:assert/strict');
const { initializeApp } = require('firebase/app');
const { getAuth, connectAuthEmulator, signInAnonymously } = require('firebase/auth');
const { initializeFirestore, connectFirestoreEmulator, doc, setDoc, getDocFromServer, terminate, FieldPath, serverTimestamp, Timestamp, query, collection, orderBy, documentId, startAt, endAt, getDocsFromServer } = require('firebase/firestore');
const { initializeApp: initializeAdmin } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { recomputeDerivedDay, refreshDependentDays } = require('../functions/lib/merge');

const host = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!host?.startsWith('127.0.0.1:') || !authHost?.startsWith('127.0.0.1:')) {
  throw new Error('Local emulators required');
}

const bins = (n) => Array.from({ length: 24 }, (_, i) => i === 9 ? n : 0);
const date = '2026-12-23';
const protocol = {
  start_time: date + 'T08:00:00Z', end_time: date + 'T08:05:00Z',
  activity_type: 'STRUCTURED', duration_minutes: 5, debt_before: 20,
  debt_after: 10, pts_recovered: 10, efficiency_pct: 50,
};
const make = (deviceId, platform, n, load, day = date) => ({
  date: day, deviceId, platform, timezone: 'Europe/Copenhagen',
  lastUpdated: day + 'T09:00:00Z', schemaVersion: 2, cognitiveModelVersion: '4c.1',
  hourlyLoad: bins(load), hourlySwitches: bins(n), totalTimeMs: 3600000, totalSwitches: n,
  cognitiveLoadPct: load, cognitiveDebt: 20, wmCapacityRemaining: 80, residueAtEOD: 0.1,
  switchVelocityPeak: n / 5, peakLoadHour: 9,
  categoryBreakdown: { productive: 40, tools: 10, social: 20, entertainment: 20, passiveWaste: 10 },
  break_events: [],
  ...(platform === 'android' ? { totalScreenTime: 1, totalPickups: 1 } : { totalFocusedTime: 1 }),
});

(async () => {
  const projectId = 'demo-cognitrack';
  const client = initializeApp({ projectId, apiKey: 'synthetic-only' });
  const auth = getAuth(client);
  connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
  const { user } = await signInAnonymously(auth);
  const db = initializeFirestore(client, { experimentalForceLongPolling: true });
  connectFirestoreEmulator(db, '127.0.0.1', Number(host.split(':')[1]));
  const admin = getFirestore(initializeAdmin({ projectId }));
  const uid = user.uid;
  const session = doc(db, 'users', uid, 'sessions', date);
  const derived = doc(db, 'users', uid, 'derived', date);
  const read = async () => (await getDocFromServer(derived)).data();
  const phone = make('phone-A', 'android', 3, 40);
  const desktop = { ...make('mac-A', 'darwin', 3, 80), tabSwitches: 2, hourlyTabSwitches: bins(2) };
  const writePhone = (p) => setDoc(session, { userId: uid, date, phoneMetrics: p,
    phoneMetricsByDevice: { [p.deviceId]: p } },
    { mergeFields: ['userId', 'date', 'phoneMetrics', new FieldPath('phoneMetricsByDevice', p.deviceId)] });
  const writeDesktop = (p) => setDoc(session, { userId: uid, date, desktopSessions: { [p.deviceId]: p } },
    { mergeFields: ['userId', 'date', new FieldPath('desktopSessions', p.deviceId)] });
  const run = (...args) => recomputeDerivedDay(admin, uid, date, ...args);

  // The actual Admin SDK rejects the pre-4A array-of-arrays write shape.
  await assert.rejects(async () => admin.doc('users/' + uid + '/derived/invalid-test')
    .set({ heatmap_weekly: [bins(0), bins(0)] }));
  await writeDesktop(desktop);
  await run();
  let d = await read();
  assert.equal(d.cognitive_debt_score_pct, 80);
  assert.equal(d.cognitive_debt_points_absolute, 20);
  assert.equal(d.metric_model_revision, '4c.1');
  assert.deepEqual(d.source_coverage.agent_model_versions, ['4c.1']);
  assert.equal(d.source_coverage.observed_desktop_tab_switches, 2);
  assert.equal(d.source_coverage.desktop_tab_counts_complete, true);
  assert.equal(d.context_switches_volatility_level, 'NORMAL');
  assert.equal(d.recovery_coefficient_by_period.noon, null);
  assert.equal(d.focus_blocks_duration_minutes_today, 60);
  assert.equal(d.source_coverage.phone_active_hours, null);
  assert.deepEqual(d.context_switches_velocity_hourly, bins(3));
  assert.equal(d.recovery_duration_minutes_today, 0);
  assert.equal(d.heatmap_weekly[0].hourly_load, null);
  console.log('PASS desktop-only derived persisted (legacy nested-array shape rejected)');

  // A stale event's structured break must survive, but stale source data must not.
  await writePhone(phone);
  const old = (await getDocFromServer(session)).data();
  const latest = { ...phone, ...make('phone-A', 'android', 10, 40), lastUpdated: date + 'T10:00:00Z' };
  await writePhone(latest);
  await Promise.all([run(old, old), run({ ...old, phoneMetrics: { ...phone, break_events: [protocol] } }, old)]);
  d = await read();
  assert.equal(d.cognitive_debt_score_pct, 58);
  assert.equal(d.context_switches_count_today, 13);
  assert.deepEqual(d.context_switches_velocity_hourly, bins(13));
  assert.deepEqual(d.combined_hourly_load, bins(58));
  assert.equal(d.focus_blocks_duration_minutes_today, 90);
  assert.equal(d.recovery_verified_break_minutes, 5);
  assert.deepEqual(d.break_events, [protocol]);
  assert.equal(d.source_coverage.observed_device_hours, 2);
  assert.equal(d.source_coverage.simultaneous_use_measured, false);
  assert.ok(d.source_revision);
  const stored = (await getDocFromServer(session)).data();
  assert.equal(stored.combinedSwitchesTotal, 13);
  assert.deepEqual(stored.combinedHourlyLoad, d.combined_hourly_load);
  assert.equal(stored.phoneMetrics.totalSwitches, 10);
  assert.deepEqual(stored.protocolBreakEvents, [protocol]);
  console.log('PASS reordered/concurrent refresh uses current snapshot and persists protocol exactly once');

  // A current history row change is always read; a future day cannot enter history.
  const yesterday = '2026-12-22';
  const oldPhone = make('phone-A', 'android', 1, 20, yesterday);
  await setDoc(doc(db, 'users', uid, 'sessions', yesterday), { userId: uid, date: yesterday, phoneMetrics: oldPhone });
  await run();
  assert.deepEqual((await read()).heatmap_weekly[6].hourly_load, bins(20));
  await setDoc(doc(db, 'users', uid, 'sessions', yesterday), { phoneMetrics: { ...oldPhone, hourlyLoad: bins(60) } }, { merge: true });
  await setDoc(doc(db, 'users', uid, 'sessions', '2026-12-24'), {
    userId: uid, date: '2026-12-24', phoneMetrics: make('phone-A', 'android', 1, 100, '2026-12-24'),
  });
  await refreshDependentDays(admin, uid, yesterday);
  d = await read();
  assert.deepEqual(d.heatmap_weekly[6].hourly_load, bins(60));
  assert.deepEqual(d.source_coverage.history_observed_dates, [yesterday]);
  assert.equal(d.history_daily.length, 30);
  assert.equal(d.history_daily.at(-2).load_pct, 20);
  assert.equal(d.history_daily.at(-3).load_pct, null);
  assert.equal(d.source_received_at, null);
  await assert.rejects(() => setDoc(session, { updatedAt: Timestamp.fromMillis(0) }, { merge: true }));
  await setDoc(session, { updatedAt: serverTimestamp() }, { merge: true });
  await run();
  d = await read();
  assert.equal(d.source_received_at, (await getDocFromServer(session)).data().updatedAt.toDate().toISOString());
  const anchor = await getDocsFromServer(query(collection(db, 'users', uid, 'derived'),
    orderBy(documentId()), startAt('2026-11-25'), endAt('2026-12-24')));
  assert.equal(anchor.docs.length, 2);
  // 24th exists as a session and may have been refreshed by refreshDependentDays.
  assert.equal(anchor.docs.at(-1).id, '2026-12-24');
  const anchoredBefore = await getDocsFromServer(query(collection(db, 'users', uid, 'derived'),
    orderBy(documentId()), startAt('2026-11-23'), endAt('2026-12-22')));
  assert.equal(anchoredBefore.empty, true); // no derived doc before 23rd.
  console.log('PASS exact 30-day history, dependency refresh, server receipt rules and bounded owner query');

  // Duplicate refresh may change computed_at, but must not write the source
  // document again (and thereby trigger an infinite loop).
  const before = (await admin.doc('users/' + uid + '/sessions/' + date).get()).updateTime;
  await run();
  const after = (await admin.doc('users/' + uid + '/sessions/' + date).get()).updateTime;
  assert.ok(before.isEqual(after));
  await assert.rejects(() => setDoc(session, { combinedLoad: 99 }, { merge: true }));
  await assert.rejects(() => setDoc(session, { date: '2026-12-24' }, { merge: true }));
  await assert.rejects(() => setDoc(derived, { context_switches_count_today: 1 }, { merge: true }));
  console.log('PASS unchanged source root, server-owned fields denied to client');

  // Phone-first independent new account/day.
  const next = '2026-12-25';
  const p2 = make('phone-A', 'android', 3, 40, next);
  await setDoc(doc(db, 'users', uid, 'sessions', next), { userId: uid, date: next, phoneMetrics: p2 });
  await recomputeDerivedDay(admin, uid, next);
  const onlyPhone = (await getDocFromServer(doc(db, 'users', uid, 'derived', next))).data();
  assert.equal(onlyPhone.focus_blocks_duration_minutes_today, 30);
  assert.equal(onlyPhone.cognitive_debt_score_pct, 40);
  assert.equal(onlyPhone.source_coverage.desktop_active_device_hours, null);
  console.log('PASS phone-only derived persisted');
  await terminate(db);
  await admin.terminate();
})().catch(err => { console.error(err); process.exitCode = 1; });
