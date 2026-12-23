/* Run only with local demo-cognitrack auth + firestore emulators. */
const assert = require('node:assert/strict');
const { initializeApp } = require('firebase/app');
const { getAuth, connectAuthEmulator, signInAnonymously } = require('firebase/auth');
const { initializeFirestore, connectFirestoreEmulator, doc, setDoc, getDocFromServer, terminate, FieldPath } = require('firebase/firestore');
const { initializeApp: initializeAdmin } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { resolvePhoneMetrics, resolveProtocolBreakEvents } = require('../packages/shared/dist');
const host = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!host?.startsWith('127.0.0.1:') || !authHost?.startsWith('127.0.0.1:')) {
  throw new Error('Local emulators required; refusing to run against any live project');
}
(async () => {
  const projectId = 'demo-cognitrack';
  const app = initializeApp({ projectId, apiKey: 'synthetic-local-only' });
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
  const { user } = await signInAnonymously(auth);
  const db = initializeFirestore(app, { experimentalForceLongPolling: true });
  connectFirestoreEmulator(db, '127.0.0.1', Number(host.split(':')[1]));
  const admin = getFirestore(initializeAdmin({ projectId }));
  const uid = user.uid, date = '2026-12-23';
  const path = 'users/' + uid + '/sessions/' + date;
  const target = doc(db, path);
  const make = (deviceId, hour, totalScreenTime, totalSwitches) => ({
    date, deviceId, platform: 'android', timezone: 'Europe/Copenhagen',
    lastUpdated: date + 'T' + hour + ':00:00Z', totalScreenTime, totalSwitches,
    hourlyLoad: Array(24).fill(10), cognitiveDebt: 4, cognitiveLoadPct: 4,
    wmCapacityRemaining: 96, residueAtEOD: 0, totalPickups: 1,
    switchVelocityPeak: 1, peakLoadHour: 10,
    categoryBreakdown: { productive: 100, tools: 0, entertainment: 0, social: 0, passiveWaste: 0 },
    break_events: [], schemaVersion: 2,
  });
  const a = make('phone-A', '09', 2, 30);
  const b = { ...make('phone-B', '10', .5, 5), totalTimeMs: 1800000 };
  const write = (p, mirror) => setDoc(target, {
    userId: uid, date, phoneMetricsByDevice: { [p.deviceId]: p },
    ...(mirror ? { phoneMetrics: p } : {}),
  }, { mergeFields: ['userId', 'date', new FieldPath('phoneMetricsByDevice', p.deviceId),
    ...(mirror ? ['phoneMetrics'] : [])] });
  const protocol = { start_time: date + 'T08:00:00Z', end_time: date + 'T08:05:00Z',
    activity_type: 'STRUCTURED', duration_minutes: 5, debt_before: 20,
    debt_after: 10, pts_recovered: 10, efficiency_pct: 50 };
  await setDoc(target, { userId: uid, date, desktopSessions: { mac: { totalTimeMs: 600000 } } });
  await admin.doc(path).set({ protocolBreakEvents: [protocol] }, { merge: true });
  await write(b, true); await write(a, false);
  let s = (await getDocFromServer(target)).data();
  assert.deepEqual(s.phoneMetricsByDevice, { 'phone-A': a, 'phone-B': b });
  assert.deepEqual(s.phoneMetrics, b);
  assert.equal(s.desktopSessions.mac.totalTimeMs, 600000);
  assert.deepEqual(resolveProtocolBreakEvents(s), [protocol]);
  console.log('PASS: offline A after B preserves both devices, mirror, desktop and server protocol');
  // Replace a complete device leaf, not recursively merge stale optional fields.
  const newer = make('phone-B', '11', 1, 10);
  await write(newer, true);
  s = (await getDocFromServer(target)).data();
  assert.deepEqual(s.phoneMetricsByDevice['phone-B'], newer);
  assert.equal(s.phoneMetrics.totalTimeMs, undefined);
  console.log('PASS: field-mask replacement clears obsolete optional fields');
  await setDoc(target, { phoneMetricsByDevice: { bogus: { lastUpdated: '2099-12-23T12:00:00Z' } } }, { merge: true });
  s = (await getDocFromServer(target)).data();
  assert.equal(resolvePhoneMetrics(s).deviceId, 'phone-B');
  console.log('PASS: malformed candidate cannot supersede valid phone');
  await assert.rejects(setDoc(target, { protocolBreakEvents: [] }, { merge: true }), { code: 'permission-denied' });
  await assert.rejects(setDoc(doc(db, 'users', 'another-uid', 'sessions', date), { userId: uid, date }), { code: 'permission-denied' });
  console.log('PASS: server-only protocol field and cross-account ownership protected');
  await terminate(db);
  await admin.terminate();
})().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
