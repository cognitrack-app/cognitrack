const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {SQLiteStore}=require('../dist-electron/electron/main/sqliteStore');
const {ActiveWindowTracker}=require('../dist-electron/electron/main/activeWindowTracker');
const {openDesktopSync}=require('../dist-electron/electron/main/desktopSync');
const {processBatch}=require('../dist-electron/electron/main/batchProcessor');
const day='2026-04-19', start=new Date(2026,3,19,9).getTime();
const app=name=>({owner:{name},get title(){throw Error('title accessed')},get url(){throw Error('URL accessed')}});
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cognitrack-tabs-'));
  const store=new SQLiteStore(root), writes=[];
  const sync=openDesktopSync(root,{getOnlineStatus:()=>true,writeSessionFn:async(...a)=>writes.push(a)});
  let wall=start,mono=0,foreground='Google Chrome',idle=0,owner=true,tick,read=async()=>app(foreground);
  const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>idle;monitor.getSystemIdleState=()=>idle>=60?'idle':'active';
  const tracker=new ActiveWindowTracker(store,()=>owner,{platform:'win32',monitor,readActiveWindow:()=>read(),now:()=>wall,monotonicNow:()=>mono,setInterval:fn=>{tick=fn;return 1},clearInterval:()=>{}});
  tracker.start();t.after(()=>{tracker.stop();sync.close();store.close();fs.rmSync(root,{recursive:true,force:true})});
  const advance=ms=>{wall+=ms;mono+=ms};
  const observe=(kind,tabId,windowId=1,extra={},authorized=()=>true)=>tracker.recordBrowserObservation({browser:'chrome',connectionId:'fixture',continuous:true,observation:kind==='blur'?{kind,seq:1,at:wall}:{kind,tabId,windowId,seq:1,at:wall},...extra},authorized);
  return {store,tracker,monitor,observe,advance,setOwner:v=>{owner=v},setIdle:v=>{idle=v},setForeground:v=>{foreground=v},setQuery:v=>{read=v},sample:async(name,ms=5000)=>{foreground=name;advance(ms);await tick()},batch:async()=>{await processBatch(store,sync.engine,'fixture','device',null,null,day);return writes.at(-1)?.[3]}};
}
const switches=f=>f.store.getEventsForDate(day).filter(e=>e.eventType==='tab-switch');

test('focused tab changes count once, separate from app switches and without extra duration',async t=>{
  const f=fixture(t);await f.sample('Google Chrome',0);
  await f.observe('focus',1);f.advance(1000);await f.observe('activate',2);await f.observe('activate',2);
  f.advance(1000);await f.observe('activate',3);await f.sample('Code',3000);
  const p=await f.batch();assert.equal(p.totalTimeMs,5000);assert.equal(p.totalSwitches,3);assert.equal(p.tabSwitches,2);
  assert.equal(p.cognitiveModelVersion,'4c.1');
  assert.equal(p.hourlySwitches[9],3);assert.equal(p.hourlyTabSwitches[9],2);assert.equal(p.switchVelocityPeak,0.6);
  const {calculateCognitiveDebt,normalizeAppId,resolveCategory}=require('@cognitrack/shared');
  const expectedEvents=[[1000,'Google Chrome'],[2000,'Google Chrome'],[5000,'Code']].map(([offset,name])=>{
    // Mirror activeWindowTracker.ts: the tracker maps every non-win32 host
    // (macOS AND the ubuntu CI runner) to 'darwin', so raw process.platform
    // ('linux' on CI) would fall through normalizeAppId to the iOS branch
    // and produce ios.unknown.* ids with wrong categories/costs.
    const appId=normalizeAppId(name,process.platform==='win32'?'win32':'darwin');
    return {id:`expected-${offset}`,timestamp:start+offset,appId,category:resolveCategory(appId),eventType:'switch',durationMs:0,deviceType:'desktop'};
  });
  const expected=calculateCognitiveDebt(expectedEvents);
  assert.ok(expected.cognitiveDebt>calculateCognitiveDebt(expectedEvents.slice(2)).cognitiveDebt);
  for(const key of ['cognitiveDebt','cognitiveLoadPct','wmCapacityRemaining','residueAtEOD','peakLoadHour']) assert.equal(p[key],expected[key]);
  assert.deepEqual(p.hourlyLoad,expected.hourlyDebt);
  assert.equal(f.store.getDailyMetrics(day).tabSwitches,2);
  assert.deepEqual(switches(f).map(e=>[e.durationMs,e.appId]),[[0,process.platform==='win32'?'win.chrome':'mac.chrome'],[0,process.platform==='win32'?'win.chrome':'mac.chrome']]);
  for(const row of f.store.getEventsForDate(day)) for(const key of ['tabId','windowId','connectionId','title','url']) assert.ok(!(key in row));
});

test('focus changes, different windows, missed sequences and new pairings establish a baseline only',async t=>{
  const f=fixture(t);await f.observe('focus',1);await f.observe('activate',2,2);
  await f.observe('focus',3,2);await f.observe('activate',4,2,{continuous:false});
  await f.observe('activate',5,2,{connectionId:'new-pair'});await f.observe('activate',6,2,{connectionId:'new-pair'});
  const p=await f.batch();assert.equal(p.tabSwitches,1);assert.equal(p.totalSwitches,1);
});

test('background browser, idle, lock, pause and account retirement cannot record a tab switch',async t=>{
  const f=fixture(t);await f.observe('focus',1);f.setForeground('Code');await f.observe('activate',2);
  f.setForeground('Google Chrome');await f.observe('activate',3);f.setIdle(70);await f.observe('activate',4);
  f.setIdle(0);await f.observe('activate',5);f.monitor.emit('lock-screen');await f.observe('activate',6);
  f.monitor.emit('unlock-screen');await f.observe('activate',7);f.tracker.stop();await f.observe('activate',8);
  f.tracker.start();await f.observe('activate',9);f.setOwner(false);await f.observe('activate',10);
  assert.equal(switches(f).length,0);
});

test('native foreground query finishing after lock or capability revocation cannot write',async t=>{
  const f=fixture(t);await f.observe('focus',1);
  let release;f.setQuery(()=>new Promise(r=>{release=r}));const pending=f.observe('activate',2);
  f.monitor.emit('lock-screen'); f.monitor.emit('unlock-screen');release(app('Google Chrome'));await pending;
  f.setQuery(async()=>app('Google Chrome'));await f.observe('focus',3);
  let allowed=true;f.setQuery(()=>new Promise(r=>{release=r}));const revoked=f.observe('activate',4,1,{},()=>allowed);allowed=false;
  release(app('Google Chrome'));await revoked;assert.equal(switches(f).length,0);
});

test('unpaired days omit tab metrics while an accepted baseline reports observed zero',async t=>{
  const f=fixture(t);await f.sample('Code',0);await f.sample('Code');let p=await f.batch();assert.equal(p.tabSwitches,undefined);
  f.setForeground('Google Chrome');await f.observe('focus',1);p=await f.batch();assert.equal(p.tabSwitches,0);assert.deepEqual(p.hourlyTabSwitches,Array(24).fill(0));
});

test('blur and application changes invalidate a tab baseline without double-counting entry',async t=>{
  const f=fixture(t);await f.sample('Google Chrome',0);await f.observe('focus',1);await f.observe('blur');
  await f.observe('activate',2);await f.sample('Code');await f.sample('Google Chrome');
  await f.observe('activate',3);await f.observe('activate',4);const p=await f.batch();assert.equal(p.tabSwitches,1);assert.equal(p.totalSwitches,3);
});

test('supported browser application aliases resolve on both desktop platforms',()=>{
  const {normalizeAppId}=require('@cognitrack/shared');
  for(const [name,platform,expected] of [['Google Chrome','darwin','mac.chrome'],['chrome.exe','win32','win.chrome'],['Microsoft Edge','darwin','mac.edge'],['msedge.exe','win32','win.edge'],['Brave Browser','win32','win.brave'],['Brave','darwin','mac.brave'],['brave.exe','win32','win.brave']]) assert.equal(normalizeAppId(name,platform),expected);
});

test('native idle-state read failure breaks tab continuity and does not fabricate a switch',async t=>{
  const f=fixture(t);await f.observe('focus',1);
  f.monitor.getSystemIdleState=()=>{throw Error('OS state unavailable')};
  await f.observe('activate',2);
  f.monitor.getSystemIdleState=()=> 'active';await f.observe('activate',3);
  assert.equal(switches(f).length,0);
});


test('desktop batch advances residue through measured foreground polling without creating switches', async t => {
  const f = fixture(t);
  await f.sample('Code', 0);
  await f.sample('Google Chrome');
  for (let i = 0; i < 92; i++) await f.sample('Google Chrome');
  await f.sample('Google Chrome', 200);
  const p = await f.batch();
  assert.equal(p.totalSwitches, 1);
  assert.equal(p.cognitiveDebt, 1.1);
  assert.equal(p.residueAtEOD, 0.041); // 1/9 * exp(-460200 / 460200)
  assert.equal(p.wmCapacityRemaining, 100);
  assert.equal(p.cognitiveModelVersion, '4c.1');
});

test('only accepted foreground activations produce anonymous receipt brackets',async t=>{
  const f=fixture(t);
  await f.observe('focus',1); f.advance(1000);
  f.setQuery(async()=>{f.advance(25);return app('Google Chrome')});
  await f.observe('activate',2);
  await f.observe('activate',2);
  await f.observe('activate',3,1,{continuous:false});
  const page=f.tracker.readLiveTransitions();
  assert.equal(page.source,'windows');
  assert.deepEqual(page.events,[{sequence:1,kind:'tab-switch',basis:'callback-receipt',fromMonoMs:1000,toMonoMs:1025}]);
  f.setOwner(false);assert.equal(f.tracker.readLiveTransitions(),null);
});
