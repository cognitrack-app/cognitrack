// Run only with local Firebase Auth + Firestore emulators and synthetic config.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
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
const { ActiveWindowTracker } = require('../dist-electron/electron/main/activeWindowTracker');
const { BrowserBridge } = require('../dist-electron/electron/main/browserBridge');
const { createAccountRequests } = require('../dist-electron/electron/main/accountRequests');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cognitrack-emulator-'));
const password = 'Synthetic-fixture-only-123!';
const emailA = `a-${randomUUID()}@example.test`, emailB = `b-${randomUUID()}@example.test`;
const creds = email => ({kind:'email', email, password});
const date = '2026-04-19', timestamp = new Date(2026,3,19,9).getTime();
// Inject only the OS observations and clock; real tracker, account storage,
// SQLite outbox, Firebase SDK and repository Firestore rules remain in the path.
async function capture(owner, names) {
  const monitor = new EventEmitter();
  monitor.getSystemIdleTime = () => 0;
  monitor.getSystemIdleState = () => 'active';
  let tick, step=0, name=names[0];
  const tracker = new ActiveWindowTracker(owner.store, () => owner.lease.isCurrent(), {
    monitor, readActiveWindow: async () => ({owner:{name}}),
    now: () => timestamp + step*5000, monotonicNow: () => step*5000,
    setInterval: fn => {tick=fn; return 1;}, clearInterval: () => {},
  });
  tracker.start();
  try { for (const [index, app] of names.entries()) {step=index; name=app; await tick();} }
  finally {tracker.stop();}
}
// Production extension client + real loopback transport + real tracker.
// Only the browser/OS API and its synthetic clock are substituted.
async function captureTabs(owner) {
  const {createBrowserClient}=await import('../../browser-extension/client.mjs');
  const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;monitor.getSystemIdleState=()=> 'active';
  let tick, offset=0, foreground='Google Chrome', stored={};
  const now=()=>timestamp+offset;
  const tracker=new ActiveWindowTracker(owner.store,()=>owner.lease.isCurrent(),{
    monitor,readActiveWindow:async()=>({owner:{name:foreground}}),now,monotonicNow:()=>offset,
    setInterval:fn=>{tick=fn;return 1},clearInterval:()=>{},
  });
  const bridge=new BrowserBridge(()=>owner.lease.isCurrent(),(event,authorized)=>tracker.recordBrowserObservation(event,authorized),()=>tracker.resetBrowserCapture(),now);
  const api={storage:{session:{get:async k=>({[k]:stored[k]}),set:async value=>Object.assign(stored,value),remove:async k=>delete stored[k]}},
    windows:{WINDOW_ID_NONE:-1,get:async id=>({id,focused:true,type:'normal',incognito:false}),getLastFocused:async()=>({id:1,focused:true,type:'normal',incognito:false})},
    tabs:{query:async()=>[{id:1}]}};
  const client=createBrowserClient(api,(url,options)=>fetch(url,{...options,headers:{...options.headers,Origin:'chrome-extension://'+'a'.repeat(32)}}),now);
  tracker.start();await bridge.start();
  try {
    await tick();await client.connect(bridge.createPairingCode(),'chrome');
    offset=1000;await client.activation({windowId:1,tabId:2});
    offset=2000;await client.activation({windowId:1,tabId:3});await client.activation({windowId:1,tabId:3});
    offset=5000;await tick();offset=10000;foreground='Code';await tick();offset=15000;await tick();
    tracker.stop();
    return {bridge,client};
  } catch(error) { tracker.stop();bridge.close();throw error; }
}
let online = false;
const accounts = new AccountController(firebaseAuthBackend, getDeviceId(root), lease =>
  openAccountStorage(root, lease, {online:()=>online,writeSession:writeDesktopSession}));

(async () => {
  const uidA = (await signUp(emailA,password)).uid; await signOut();
  const uidB = (await signUp(emailB,password)).uid; await signOut();
  assert.notEqual(uidA,uidB);
  await accounts.signIn(creds(emailA));
  const a=accounts.current; assert.equal(a.lease.uid,uidA);
  const browser=await captureTabs(a);
  await accounts.signOut(); // retire, locally batch A, no network
  try { await browser.client.activation({windowId:1,tabId:4});assert.equal((await browser.client.status()).paired,false); } finally { browser.bridge.close(); }
  online=true;
  await accounts.signIn(creds(emailB));
  const b=accounts.current; assert.equal(b.lease.uid,uidB);
  assert.equal(b.sync.engine.getPendingCount(),0);
  assert.deepEqual(b.store.getEventsForDate(date),[]);
  await capture(b,['Terminal','Code']);
  await processBatch(b.store,b.sync.engine,uidB,b.lease.deviceId,null,null,date);
  assert.equal(b.sync.engine.getSyncedCount(),1);
  const bDoc = await getDocFromServer(doc(db,'users',uidB,'sessions',date));
  assert.equal(bDoc.data().userId,uidB);
  assert.equal(bDoc.data().desktopSessions[b.lease.deviceId].totalSwitches,1);
  assert.equal(bDoc.data().desktopSessions[b.lease.deviceId].totalTimeMs,5000);
  assert.equal(bDoc.data().desktopSessions[b.lease.deviceId].hourlySwitches[9],1);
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
  const desktop=aDoc.data().desktopSessions[returned.lease.deviceId];
  assert.equal(desktop.totalSwitches,3);
  assert.equal(desktop.tabSwitches,2);
  assert.equal(desktop.hourlyTabSwitches[9],2);
  assert.equal(desktop.hourlyTabSwitches.reduce((sum,n)=>sum+n,0),2);
  assert.equal(desktop.totalTimeMs,15000);
  assert.equal(desktop.totalFocusedTime,15000/3600000);
  assert.equal(desktop.hourlySwitches[9],3);
  assert.equal(desktop.hourlySwitches.reduce((sum,n)=>sum+n,0),3);
  assert.equal(returned.store.getDailyMetrics(date).totalTimeMs,15000);
  assert.equal('appId' in desktop,false);
  assert.equal('title' in desktop,false);
  assert.equal('url' in desktop,false);
  assert.equal('tabId' in desktop,false);
  assert.equal('windowId' in desktop,false);
  assert.equal(returned.store.getDailyMetrics(date).tabSwitches,2);
  await registerDevice(uidA,returned.lease.deviceId,'darwin','Fixture','1.0.0');
  assert.ok((await getDocFromServer(doc(db,'users',uidA,'devices',returned.lease.deviceId))).exists());
  // Synthetic phone contract, not an actual Flutter device.
  const phone={date, deviceId:'phone-fixture',platform:'android',cognitiveLoadPct:37,totalSwitches:4};
  await writePhoneSession(uidA,date,phone);
  const requests=createAccountRequests(token=>accounts.match(token),fetchSessionByDate);
  assert.equal((await requests.mobile(returned.lease.token,date)).cognitiveLoadPct,37);
  const merged=await getDocFromServer(doc(db,'users',uidA,'sessions',date));
  assert.equal(merged.data().desktopSessions[returned.lease.deviceId].totalSwitches,3);
  assert.equal(merged.data().desktopSessions[returned.lease.deviceId].tabSwitches,2);
  assert.equal(merged.data().desktopSessions[returned.lease.deviceId].totalTimeMs,15000);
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
  console.log('[emulator] PASS: real browser client through authenticated loopback bridge and injected browser/OS samples, separate tab counts and combined switch sync, main Firebase email and synthetic Google credential auth, scoped offline A/B replay, actual repository Firestore rules deny cross-account access, registration, phone+desktop document merge');
})().catch(error=>{console.error('[emulator] FAILED',error);process.exitCode=1;})
  .finally(async()=>{ await accounts.signOut().catch(()=>{}); await terminate(db).catch(()=>{}); fs.rmSync(root,{recursive:true,force:true}); });
