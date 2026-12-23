const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AccountController, AccountLease, openAccountStorage } = require('../dist-electron/electron/main/accounts');
const { getDeviceId } = require('../dist-electron/electron/main/deviceId');
const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');
const { openDesktopSync } = require('../dist-electron/electron/main/desktopSync');
const { ActiveWindowTracker } = require('../dist-electron/electron/main/activeWindowTracker');
const { processBatch } = require('../dist-electron/electron/main/batchProcessor');
const { EventEmitter } = require('node:events');

const date = '2026-04-19';
const timestamp = new Date(2026, 3, 19, 9).getTime();
const event = name => ({ timestamp, appId: name, category: 'productive', eventType: 'switch', durationMs: 60000, deviceType: 'desktop' });
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a; reject=b;}); return {promise,resolve,reject}; };
function profile(t) { const root=fs.mkdtempSync(path.join(os.tmpdir(),'cognitrack-account-test-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true})); return root; }
function stubBackend() {
  let uid = null;
  return { currentUid: () => uid, signIn: async request => { uid=request.email; return uid; }, signOut: async()=>{ uid=null; }, setUid: value=>{uid=value;} };
}
function controller(root, backend, writes, online) {
  return new AccountController(backend,getDeviceId(root),lease=>openAccountStorage(root,lease,{
    online, writeSession: async (...args)=>{writes.push(args);},
  }));
}
const credentials = email => ({kind:'email',email,password:'fixture-only'});

test('isolates same-day A/B history and offline queue; returning A replays its own pending data', async t => {
  const root=profile(t), backend=stubBackend(), writes=[];
  let online=false;
  // Old unowned database and old queue are never selected by the new runtime.
  const legacyDir=path.join(root,'db'); const legacy=new SQLiteStore(legacyDir);
  legacy.insertEvent(event('legacy-only')); legacy.close();
  const legacyQueue=openDesktopSync(legacyDir,{writeSessionFn:async()=>{},getOnlineStatus:()=>false});
  legacyQueue.engine.push('legacy',date,'legacy-device',{deviceId:'legacy-device',date}); legacyQueue.close();
  const accounts=controller(root,backend,writes,()=>online);
  assert.equal(accounts.current,null);
  await accounts.signIn(credentials('A'));
  const a=accounts.current, token=a.lease.token;
  a.store.insertEvent(event('A-private'));
  await processBatch(a.store,a.sync.engine,a.lease.uid,a.lease.deviceId,null,null,date);
  assert.equal(a.sync.engine.getPendingCount(),1);
  await accounts.signOut();
  assert.equal(a.lease.isCurrent(),false);
  online=true;
  await accounts.signIn(credentials('B'));
  const b=accounts.current;
  assert.deepEqual(b.store.getEventsForDate(date),[]);
  assert.equal(b.sync.engine.getPendingCount(),0);
  b.store.insertEvent(event('B-private'));
  await processBatch(b.store,b.sync.engine,b.lease.uid,b.lease.deviceId,null,null,date);
  assert.equal(writes.length,1); assert.equal(writes[0][0],'B');
  await accounts.signOut();
  await accounts.signIn(credentials('A'));
  const returning=accounts.current;
  assert.notEqual(returning.lease.token,token);
  assert.deepEqual(returning.store.getEventsForDate(date).map(e=>e.appId),['A-private']);
  assert.equal(returning.sync.engine.getPendingCount(),1);
  await returning.sync.engine.flush();
  assert.deepEqual(writes.map(r=>r[0]),['B','A']);
  await accounts.signOut();
  const preserved=new SQLiteStore(legacyDir);
  assert.deepEqual(preserved.getEventsForDate(date).map(e=>e.appId),['legacy-only']); preserved.close();
  const queue=openDesktopSync(legacyDir,{writeSessionFn:async()=>{},getOnlineStatus:()=>false});
  assert.equal(queue.engine.getPendingCount(),1); queue.close();
});

test('invalidates synchronously on sign-out and rejects a delayed sign-in after cancellation', async t=>{
  const root=profile(t), backend=stubBackend(), writes=[];
  const accounts=controller(root,backend,writes,()=>false);
  await accounts.signIn(credentials('A')); const a=accounts.current;
  const leaving=accounts.signOut(); assert.equal(accounts.current,null); assert.equal(a.lease.isCurrent(),false);
  await leaving;
  const entered=deferred(), complete=deferred();
  backend.signIn=async()=>{entered.resolve(); await complete.promise; backend.setUid('A'); return 'A';};
  const login=accounts.signIn(credentials('A')); await entered.promise;
  const logout=accounts.signOut(); complete.resolve();
  assert.equal(await login,false); await logout;
  assert.equal(accounts.current,null); assert.equal(backend.currentUid(),null);
});

test('rejects a credential exchange that is not backed by main-process Firebase identity', async t=>{
  const root=profile(t), backend=stubBackend(); backend.signIn=async()=> 'claimed-uid';
  const accounts=controller(root,backend,[],()=>true);
  await assert.rejects(accounts.signIn(credentials('A')));
  assert.equal(accounts.current,null);
  assert.equal(fs.existsSync(path.join(root,'accounts-v1')),false);
});

test('revokes when the observed main-process UID no longer matches', async t=>{
  const root=profile(t), backend=stubBackend(); const accounts=controller(root,backend,[],()=>true);
  await accounts.signIn(credentials('A')); const a=accounts.current;
  backend.setUid('B'); accounts.checkAuth();
  assert.equal(a.lease.isCurrent(),false); assert.equal(accounts.current,null);
});

test('scoped writer refuses a mismatched installation and mismatched account before network access', async t=>{
  const root=profile(t), backend=stubBackend(), writes=[]; const accounts=controller(root,backend,writes,()=>true);
  await accounts.signIn(credentials('A')); const a=accounts.current;
  a.sync.engine.push('B',date,a.lease.deviceId,{deviceId:a.lease.deviceId,date});
  a.sync.engine.push('A',date,'wrong-device',{deviceId:'wrong-device',date});
  await a.sync.engine.flush();
  assert.equal(writes.length,0); assert.equal(a.sync.engine.getPendingCount(),2);
  await accounts.signOut();
});

test('device identity persists per installation and ignores legacy hardware identifier', t=>{
  const a=profile(t), b=profile(t);
  fs.writeFileSync(path.join(a,'device-id.txt'),'a'.repeat(64));
  const first=getDeviceId(a); assert.match(first,/^[0-9a-f]{64}$/); assert.notEqual(first,'a'.repeat(64));
  assert.equal(getDeviceId(a),first); assert.notEqual(getDeviceId(b),first);
  assert.equal(fs.readFileSync(path.join(a,'device-id.txt'),'utf8'),'a'.repeat(64));
});

test('late active-window result is discarded after stop; restarted tracker has fresh app state', async t=>{
  const root=profile(t), store=new SQLiteStore(root); t.after(()=>store.close());
  const monitor=new EventEmitter(); monitor.getSystemIdleTime=()=>0; monitor.getSystemIdleState=()=> 'active';
  let tick, wall=Date.now(), mono=100; const first=deferred(); let query=()=>first.promise;
  const tracker=new ActiveWindowTracker(store,()=>true,{
    monitor, readActiveWindow:()=>query(), setInterval:fn=>{tick=fn; return 1;}, clearInterval:()=>{},
    now:()=>wall, monotonicNow:()=>mono,
  });
  tracker.start(); const stale=tick(); tracker.stop();
  first.resolve({owner:{name:'Terminal'}}); await stale;
  const today=new Date(); const day=`${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
  assert.deepEqual(store.getEventsForDate(day),[]);
  query=async()=>({owner:{name:'Terminal'}}); tracker.start(); await tick(); wall+=5000; mono+=5000; await tick(); tracker.stop();
  assert.equal(store.getEventsForDate(day).length,1);
  wall+=60_000; mono+=60_000; tracker.start(); await tick(); wall+=5000; mono+=5000; await tick(); tracker.stop();
  assert.deepEqual(store.getEventsForDate(day).map(e=>[e.eventType,e.durationMs]), [['active',5000],['active',5000]]);
  assert.equal(monitor.listenerCount('lock-screen'),0);
});

test('logout durably batches unprocessed owned events without uploading them', async t => {
  const root=profile(t), backend=stubBackend(), writes=[];
  const accounts=controller(root,backend,writes,()=>true);
  await accounts.signIn(credentials('A'));
  accounts.current.store.insertEvent(event('unbatched-A'));
  await accounts.signOut();
  assert.deepEqual(writes,[]);
  await accounts.signIn(credentials('B'));
  assert.equal(accounts.current.store.getDailyMetrics(date),null);
  await accounts.signOut();
  await accounts.signIn(credentials('A'));
  assert.equal(accounts.current.store.getDailyMetrics(date).totalSwitches,1);
  assert.equal(accounts.current.sync.engine.getPendingCount(),1);
  await accounts.current.sync.engine.flush();
  assert.deepEqual(writes.map(r=>r[0]),['A']);
  await accounts.signOut();
});

test('scoped IPC never returns account A data after B replaces the session, including late remote responses', async t => {
  const { createAccountRequests } = require('../dist-electron/electron/main/accountRequests');
  const root=profile(t), backend=stubBackend();
  const accounts=controller(root,backend,[],()=>false);
  await accounts.signIn(credentials('A'));
  const a=accounts.current, token=a.lease.token;
  a.store.insertEvent(event('A-private'));
  await processBatch(a.store,a.sync.engine,a.lease.uid,a.lease.deviceId,null,null,date);
  const fetch=deferred();
  const requests=createAccountRequests(key=>accounts.match(key),async (uid,day)=>{
    assert.equal(uid,'A'); assert.equal(day,date); return fetch.promise;
  });
  assert.equal(requests.range(token,date,date)[0].totalSwitches,1);
  const pending=requests.mobile(token,date);
  await accounts.signOut(); await accounts.signIn(credentials('B'));
  const b=accounts.current;
  fetch.resolve({phoneMetrics:{cognitiveLoadPct:77}});
  assert.equal(await pending,null);
  assert.deepEqual(requests.range(token,date,date),[]);
  assert.deepEqual(requests.range(b.lease.token,date,date),[]);
  assert.equal(await requests.mobile(token,date),null);
  await accounts.signOut();
});

test('no daily snapshot is marked computed when durable outbox insertion fails', async t => {
  const root=profile(t), store=new SQLiteStore(root);
  t.after(()=>store.close());
  store.insertEvent(event('unbatched'));
  const queue=openDesktopSync(root,{writeSessionFn:async()=>{},getOnlineStatus:()=>false});
  queue.close();
  await assert.rejects(processBatch(store,queue.engine,'A','fixture-device',null,null,date));
  assert.equal(store.getDailyMetrics(date),null);
  assert.deepEqual(store.getUnprocessedEventDates(),[date]);
});

test('desktop mobile read selects valid mapped phone even when the legacy mirror is older', async () => {
  const { createAccountRequests } = require('../dist-electron/electron/main/accountRequests');
  const owner = { lease: { uid: 'A' }, store: {} };
  const makePhone = (deviceId, lastUpdated, totalScreenTime, totalSwitches) => ({
    date, deviceId, lastUpdated, platform: 'android', timezone: 'Europe/Copenhagen',
    hourlyLoad: Array(24).fill(0), cognitiveDebt: 4, cognitiveLoadPct: 4,
    wmCapacityRemaining: 96, residueAtEOD: 0, totalScreenTime, totalSwitches,
    totalPickups: 1, switchVelocityPeak: 1, peakLoadHour: 10,
    categoryBreakdown: { productive: 100, tools: 0, social: 0, entertainment: 0, passiveWaste: 0 },
    break_events: [], schemaVersion: 2,
  });
  const a = makePhone('a', '2026-04-19T08:00:00Z', 1, 2);
  const b = makePhone('b', '2026-04-19T09:00:00Z', 2, 8);
  const requests = createAccountRequests(t => t === 'valid' ? owner : null, async () => ({
    date, phoneMetrics: a, phoneMetricsByDevice: { a, b },
  }));
  const actual = await requests.mobile('valid', date);
  assert.equal(actual.deviceId, 'b');
  assert.equal(actual.totalScreenTimeMin, 120);
  assert.equal(actual.appSwitches, 8);
  assert.equal(await requests.mobile('invalid', date), null);
});

test('derived IPC uses server totals, keeps zero distinct, rejects old version and revoked account', async () => {
  const { createAccountRequests } = require('../dist-electron/electron/main/accountRequests');
  const owner = { lease: { uid: 'A' }, store: {} };
  let active = owner;
  const payload = {
    date, formula_version: '4b.1', source_received_at: '2026-04-19T10:01:00Z',
    source_coverage: { observed_source_count: 2, phone_active_hours: 0, desktop_active_device_hours: 1,
      observed_device_hours: 1, phone_switches: 0, desktop_switches: 13 },
    cognitive_debt_score_pct: 58, context_switches_count_today: 13, working_memory_strain_pct: 22,
  };
  const make = value => createAccountRequests(t => t === 'valid' ? active : null,
    async () => { throw Error('Must not fetch raw phone'); }, async () => value);
  const result = await make(payload).derived('valid', date);
  assert.equal(result.loadPct, 58);
  assert.equal(result.switches, 13);
  assert.equal(result.wmCapacityPct, 78);
  assert.equal(result.phoneHours, 0);
  assert.equal(result.deviceHours, 1);
  assert.equal(await make({...payload,formula_version:'4a.1'}).derived('valid',date),null);
  const empty = await make({...payload,source_coverage:{observed_source_count:0}}).derived('valid',date);
  assert.equal(empty.loadPct,null);
  assert.equal(empty.switches,null);
  const late = deferred();
  const pending = make(late.promise).derived('valid',date);
  active = {lease:{uid:'B'},store:{}};
  late.resolve(payload);
  assert.equal(await pending,null);
});
