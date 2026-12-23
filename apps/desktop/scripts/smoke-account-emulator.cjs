// Run only with local Firebase Auth + Firestore emulators and synthetic config.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const config = require('../dist-electron/firebase-config.json');
assert.equal(config.FIREBASE_PROJECT_ID, 'demo-cognitrack');
function endpoint(name) {
  const value = process.env[name];
  assert.match(value ?? '', /^(127\.0\.0\.1|localhost):[0-9]+$/, `${name} must point to a local emulator`);
  return value;
}
const authEndpoint = endpoint('FIREBASE_AUTH_EMULATOR_HOST');
const firestoreEndpoint = endpoint('FIRESTORE_EMULATOR_HOST');
require('../dist-electron/electron/main/loadFirebaseConfig');
const { auth, db, signUp, signOut, writeDesktopSession, writePhoneSession, registerDevice, fetchSessionByDate } = require('@cognitrack/api-client');
const { connectAuthEmulator } = require('firebase/auth');
const { connectFirestoreEmulator, getDocFromServer, doc, terminate } = require('firebase/firestore');
connectAuthEmulator(auth, `http://${authEndpoint}`, { disableWarnings: true });
const [host, port] = firestoreEndpoint.split(':');
connectFirestoreEmulator(db, host, Number(port));
const { firebaseAuthBackend } = require('../dist-electron/electron/main/firebaseAuthBackend');
const { AccountController, openAccountStorage } = require('../dist-electron/electron/main/accounts');
const { getDeviceId } = require('../dist-electron/electron/main/deviceId');
const { processBatch } = require('../dist-electron/electron/main/batchProcessor');
const { createAccountRequests } = require('../dist-electron/electron/main/accountRequests');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cognitrack-emulator-'));
const password = 'Synthetic-fixture-only-123!';
const emailA = `a-${randomUUID()}@example.test`, emailB = `b-${randomUUID()}@example.test`;
const creds = email => ({kind:'email', email, password});
const date = '2026-04-19', timestamp = new Date(2026,3,19,9).getTime();
const event = appId => ({timestamp,appId,category:'productive',eventType:'switch',durationMs:60000,deviceType:'desktop'});
let online = false;
const accounts = new AccountController(firebaseAuthBackend, getDeviceId(root), lease =>
  openAccountStorage(root, lease, {online:()=>online,writeSession:writeDesktopSession}));

(async () => {
  const uidA = (await signUp(emailA,password)).uid; await signOut();
  const uidB = (await signUp(emailB,password)).uid; await signOut();
  assert.notEqual(uidA,uidB);
  await accounts.signIn(creds(emailA));
  const a=accounts.current; assert.equal(a.lease.uid,uidA);
  a.store.insertEvent(event('A-private'));
  await accounts.signOut(); // retire, locally batch A, no network
  online=true;
  await accounts.signIn(creds(emailB));
  const b=accounts.current; assert.equal(b.lease.uid,uidB);
  assert.equal(b.sync.engine.getPendingCount(),0);
  assert.deepEqual(b.store.getEventsForDate(date),[]);
  b.store.insertEvent(event('B-private'));
  await processBatch(b.store,b.sync.engine,uidB,b.lease.deviceId,null,null,date);
  assert.equal(b.sync.engine.getSyncedCount(),1);
  const bDoc = await getDocFromServer(doc(db,'users',uidB,'sessions',date));
  assert.equal(bDoc.data().userId,uidB);
  assert.equal(bDoc.data().desktopSessions[b.lease.deviceId].totalSwitches,1);
  await assert.rejects(getDocFromServer(doc(db,'users',uidA,'sessions',date)), e=>e.code==='permission-denied');
  await assert.rejects(writeDesktopSession(uidA,date,b.lease.deviceId,bDoc.data().desktopSessions[b.lease.deviceId]),e=>e.code==='permission-denied');
  await accounts.signOut();
  await accounts.signIn(creds(emailA));
  const returned=accounts.current;
  assert.equal(returned.lease.uid,uidA);
  assert.equal(returned.sync.engine.getPendingCount(),1);
  await returned.sync.engine.flush();
  assert.equal(returned.sync.engine.getSyncedCount(),1);
  const aDoc=await getDocFromServer(doc(db,'users',uidA,'sessions',date));
  assert.equal(aDoc.data().userId,uidA);
  assert.equal(aDoc.data().desktopSessions[returned.lease.deviceId].totalSwitches,1);
  await registerDevice(uidA,returned.lease.deviceId,'darwin','Fixture','1.0.0');
  assert.ok((await getDocFromServer(doc(db,'users',uidA,'devices',returned.lease.deviceId))).exists());
  // Synthetic phone contract, not an actual Flutter device.
  const phone={date, deviceId:'phone-fixture',platform:'android',cognitiveLoadPct:37,totalSwitches:4};
  await writePhoneSession(uidA,date,phone);
  const requests=createAccountRequests(token=>accounts.match(token),fetchSessionByDate);
  assert.equal((await requests.mobile(returned.lease.token,date)).cognitiveLoadPct,37);
  const merged=await getDocFromServer(doc(db,'users',uidA,'sessions',date));
  assert.equal(merged.data().desktopSessions[returned.lease.deviceId].totalSwitches,1);
  await accounts.signOut();
  assert.equal(firebaseAuthBackend.currentUid(),null);
  // Firebase Auth emulator explicitly accepts a synthetic JSON provider ID token.
  // This exercises main's Google credential exchange, not the real browser popup.
  const googleRequest={kind:'google',idToken:JSON.stringify({sub:randomUUID(),email:`google-${randomUUID()}@example.test`,email_verified:true}),accessToken:null};
  assert.equal(await accounts.signIn(googleRequest),true);
  const googleUid=accounts.current.lease.uid, googleToken=accounts.current.lease.token;
  assert.ok(googleUid); assert.notEqual(googleUid,uidA); assert.notEqual(googleUid,uidB);
  await accounts.signOut();
  assert.equal(await accounts.signIn(googleRequest),true);
  assert.equal(accounts.current.lease.uid,googleUid);
  assert.notEqual(accounts.current.lease.token,googleToken);
  await accounts.signOut();
  console.log('[emulator] PASS: real main Firebase email and synthetic Google credential auth, scoped offline A/B replay, actual repository Firestore rules deny cross-account access, registration, phone+desktop document merge');
})().catch(error=>{console.error('[emulator] FAILED',error);process.exitCode=1;})
  .finally(async()=>{ await accounts.signOut().catch(()=>{}); await terminate(db).catch(()=>{}); fs.rmSync(root,{recursive:true,force:true}); });
