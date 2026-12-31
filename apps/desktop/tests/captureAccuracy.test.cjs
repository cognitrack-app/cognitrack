const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');
const { ActiveWindowTracker } = require('../dist-electron/electron/main/activeWindowTracker');
const { openDesktopSync } = require('../dist-electron/electron/main/desktopSync');
const { processBatch } = require('../dist-electron/electron/main/batchProcessor');
const { extractBreakEvents } = require('../dist-electron/electron/main/breakExtractor');
const day = '2026-04-19';
const platformPrefix=process.platform==='win32'?'win':'mac';
const start = new Date(2026, 3, 19, 9).getTime();
const dayOf = time => { const d = new Date(time); return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-'); };
const app = name => ({ owner: { name, processId: 1, path: '/fixture' }, id: 1,
  get title() { throw new Error('Window title must not be accessed'); },
  get url() { throw new Error('Browser URL must not be accessed'); } });

function fixture(t, time=start) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cognitrack-capture-'));
  const store=new SQLiteStore(root), writes=[];
  const connection=openDesktopSync(root,{getOnlineStatus:()=>true,writeSessionFn:async (...args)=>writes.push(args)});
  let wall=time, mono=100, idle=0, state='active', next=app('Code'), tick;
  t.mock.method(Date,'now',()=>wall);
  const monitor=new EventEmitter();
  monitor.getSystemIdleTime=()=>idle;
  monitor.getSystemIdleState=()=>state;
  const tracker=new ActiveWindowTracker(store,()=>true,{
    platform: 'darwin', monitor, readActiveWindow:async()=>typeof next==='function' ? next() : next,
    now:()=>wall, monotonicNow:()=>mono,
    setInterval:fn=>{tick=fn; return 1;},clearInterval:()=>{},
  });
  tracker.start();
  t.after(()=>{tracker.stop();connection.close();store.close();fs.rmSync(root,{recursive:true,force:true});});
  return { store, tracker, monitor, writes, engine: connection.engine,
    sample: async (name='Code', delta=5000, idleSeconds=0, clockDelta=delta) => {
      wall+=clockDelta;mono+=delta;idle=idleSeconds;state=idle>=60?'idle':'active';
      next=typeof name==='string'? app(name):name;
      await tick();
    },
    beginQuery:()=>tick(), setQuery:fn=>{next=fn;}, setState:s=>{state=s;},
    batch:async (date=day)=>{await processBatch(store,connection.engine,'fixture-user','fixture-device',null,null,date);return writes.at(-1)?.[3];},
  };
}
const activeRows = rows => rows.filter(row=>row.eventType==='active');
const switchRows = rows => rows.filter(row=>row.eventType==='switch');
const elapsed = rows => rows.reduce((sum,row)=>sum+row.durationMs,0);

test('first observation is not a switch; uninterrupted activity contributes real measured time',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code'); await f.sample('Code');
  const payload=await f.batch();
  assert.equal(payload.totalSwitches,0);
  assert.equal(payload.totalTimeMs,10_000);
  assert.equal(payload.totalFocusedTime,10_000/3_600_000);
  assert.equal(payload.cognitiveDebt,0);
  assert.deepEqual(payload.hourlySwitches,Array(24).fill(0));
});

test('elapsed interval belongs to previous app and every observed switch is exported in its hour',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code'); await f.sample('Spotify'); await f.sample('Spotify'); await f.sample('Spotify');
  const rows=f.store.getEventsForDate(day), payload=await f.batch();
  assert.equal(elapsed(activeRows(rows).filter(r=>r.appId===platformPrefix+'.vscode')),10_000);
  assert.equal(elapsed(activeRows(rows).filter(r=>r.appId===platformPrefix+'.spotify')),10_000);
  assert.equal(switchRows(rows).length,1);
  assert.equal(payload.totalSwitches,1); assert.equal(payload.totalTimeMs,20_000);
  assert.equal(payload.totalFocusedTime,10_000/3_600_000);
  assert.equal(payload.hourlySwitches[9],1);
  assert.equal(payload.hourlySwitches.reduce((a,b)=>a+b,0),1);
  assert.equal(payload.categoryBreakdown.productive,50);
  assert.equal(payload.categoryBreakdown.entertainment,50);
});

test('different applications sharing one normalized category identity still count as a switch',async t=>{
  const f=fixture(t); await f.sample(process.platform==='win32'?'cmd':'Terminal',0); await f.sample(process.platform==='win32'?'powershell':'Warp');
  assert.deepEqual(switchRows(f.store.getEventsForDate(day)).map(r=>r.timestamp),[start+5000]);
});

test('pause, lock, suspend and resume do not add unobserved time or fabricated switches',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code');
  f.tracker.stop(); f.tracker.start(); await f.sample('Spotify',600_000); await f.sample('Spotify');
  f.monitor.emit('lock-screen'); await f.sample('Code',600_000); f.monitor.emit('unlock-screen');
  await f.sample('Code'); await f.sample('Code');
  f.monitor.emit('suspend'); await f.sample('Spotify',600_000); f.monitor.emit('resume');
  await f.sample('Spotify'); await f.sample('Spotify');
  const payload=await f.batch(); assert.equal(payload.totalTimeMs,20_000); assert.equal(payload.totalSwitches,0);
  assert.deepEqual(payload.break_events,[]);
});

test('an in-flight result cannot bridge a lock/unlock transition',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code');
  let finish; f.setQuery(()=>new Promise(resolve=>{finish=resolve;}));
  const outstanding=f.beginQuery(); f.monitor.emit('lock-screen'); f.monitor.emit('unlock-screen');
  finish(app('Spotify')); await outstanding;
  await f.sample('Spotify'); await f.sample('Spotify');
  const payload=await f.batch(); assert.equal(payload.totalTimeMs,10_000); assert.equal(payload.totalSwitches,0);
});

test('missing observation, long polling gap and backwards wall clock cannot invent activity',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code');
  await f.sample(()=>undefined); await f.sample('Spotify'); await f.sample('Spotify');
  await f.sample('Code',120_000); await f.sample('Code');
  await f.sample('Spotify',5_000,0,-1_000); await f.sample('Spotify'); await f.sample('Spotify');
  const payload=await f.batch(); assert.equal(payload.totalTimeMs,20_000); assert.equal(payload.totalSwitches,0);
});

test('confirmed inactivity coalesces into one bounded break and resume does not count as a switch',async t=>{
  const f=fixture(t); await f.sample('Code',0);
  for(let i=1;i<=60;i++) await f.sample('Code',5000,60+i*5);
  await f.sample('Code',5000,5); await f.sample('Code');
  const payload=await f.batch(); assert.equal(payload.totalTimeMs,5_000); assert.equal(payload.totalSwitches,0);
  assert.equal(payload.break_events.length,1);
  const [b]=payload.break_events; assert.equal(b.duration_minutes,5);
  assert.equal(b.start_time,new Date(start).toISOString()); assert.equal(b.end_time,new Date(start+300_000).toISOString());
  assert.equal(b.activity_type,'IDLE');
});

test('an old lone idle marker does not fabricate a break until the current date',()=>{
  const legacy=[{timestamp:start,eventType:'idle',durationMs:0,appId:'idle',category:'productive',deviceType:'desktop'}];
  assert.deepEqual(extractBreakEvents(legacy,Array(24).fill(0)),[]);
});

test('a continuous active interval spanning local midnight is split between dates',async t=>{
  const midnight=new Date(2026,3,20,0).getTime(); const f=fixture(t,midnight-5_000);
  await f.sample('Code',0); await f.sample('Spotify',10_000);
  assert.equal((await f.batch(dayOf(midnight-1))).totalTimeMs,5_000);
  const tomorrow=await f.batch(dayOf(midnight));
  assert.equal(tomorrow.totalTimeMs,5_000); assert.equal(tomorrow.totalSwitches,1); assert.equal(tomorrow.hourlySwitches[0],1);
  assert.equal(tomorrow.totalFocusedTime,5_000/3_600_000);
});

test('backdated newly inserted raw event makes an already computed date dirty again',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code'); await f.batch();
  assert.deepEqual(f.store.getUnprocessedEventDates(),[]);
  f.store.insertEvent({timestamp:start-1000,appId:'mac.vscode',category:'productive',eventType:'active',durationMs:1000,deviceType:'desktop'});
  assert.deepEqual(f.store.getUnprocessedEventDates(),[day]);
  assert.equal((await f.batch()).totalTimeMs,6_000); assert.deepEqual(f.store.getUnprocessedEventDates(),[]);
});

test('dirty-date batching republishes late prior-day spans as well as today, once each',async t=>{
  const midnight=new Date(2026,3,20,0).getTime(); const f=fixture(t,midnight-10_000);
  await f.sample('Code',0); await f.sample('Code'); await f.batch(dayOf(midnight-1));
  await f.sample('Spotify',10_000); // writes a previous-day span after its snapshot
  const { persistDirtyBatches }=require('../dist-electron/electron/main/batchProcessor');
  persistDirtyBatches(f.store,f.engine,'fixture-user','fixture-device');
  await f.engine.flush();
  const last=f.writes.slice(-2).map(args=>[args[1],args[3].totalTimeMs]);
  assert.deepEqual(last,[[dayOf(midnight-1),10_000],[dayOf(midnight),5_000]]);
  assert.deepEqual(f.store.getUnprocessedEventDates(),[]);
  persistDirtyBatches(f.store,f.engine,'fixture-user','fixture-device'); await f.engine.flush();
  assert.equal(f.writes.length,3);
});

test('local daily summary keeps the measured time and hourly switch distribution',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Spotify'); await f.batch();
  const summary=f.store.getDailyMetrics(day);
  assert.equal(summary.totalTimeMs,5_000);
  assert.equal(JSON.parse(summary.hourlySwitches)[9],1);
  assert.equal(JSON.parse(summary.hourlySwitches).reduce((a,b)=>a+b,0),1);
});

test('a zero-activity idle-only day does not report 100 percent passive waste',async t=>{
  const f=fixture(t); await f.sample('Code',0,60); await f.sample('Code',5000,65);
  const payload=await f.batch(); assert.equal(payload.totalTimeMs,0);
  assert.deepEqual(payload.categoryBreakdown,{productive:0,tools:0,social:0,entertainment:0,passiveWaste:0});
});

test('additive storage migration preserves old snapshots and seeds only previously unprocessed dates',async t=>{
  const Database=require('better-sqlite3');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cognitrack-capture-migration-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const db=new Database(path.join(root,'cognitrack.db'));
  // Phase 2B schema: no capture_dirty_days and no measured-duration columns.
  db.exec(`CREATE TABLE app_events(id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL,
    appId TEXT NOT NULL, category TEXT NOT NULL, eventType TEXT NOT NULL, durationMs INTEGER NOT NULL DEFAULT 0,
    deviceType TEXT NOT NULL DEFAULT 'desktop');
    CREATE TABLE daily_metrics(date TEXT PRIMARY KEY, cognitiveDebt REAL NOT NULL DEFAULT 0,
      cognitiveLoadPct REAL NOT NULL DEFAULT 0, wmCapacityRemaining REAL NOT NULL DEFAULT 100,
      residueAtEOD REAL NOT NULL DEFAULT 0, totalSwitches INTEGER NOT NULL DEFAULT 0,
      totalFocusedTime REAL NOT NULL DEFAULT 0, switchVelocityPeak REAL NOT NULL DEFAULT 0,
      peakLoadHour INTEGER NOT NULL DEFAULT 0, hourlyLoad TEXT NOT NULL DEFAULT '[]',
      categoryBreakdown TEXT NOT NULL DEFAULT '{}', synced INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL);`);
  const prior=new Date(2026,3,18,9).getTime(), previousDay='2026-04-18';
  db.prepare('INSERT INTO daily_metrics(date,totalSwitches,updatedAt) VALUES(?,?,?)').run(previousDay,1,prior+1000);
  const insert=db.prepare("INSERT INTO app_events(timestamp,appId,category,eventType,durationMs,deviceType) VALUES(?,'legacy','productive','switch',60000,'desktop')");
  insert.run(prior); insert.run(start); db.close();
  let store=new SQLiteStore(root);
  try {
    assert.equal(store.getDailyMetrics(previousDay).totalSwitches,1);
    assert.equal(store.getDailyMetrics(previousDay).totalTimeMs,null);
    assert.equal(store.getDailyMetrics(previousDay).hourlySwitches,null);
    assert.deepEqual(store.getUnprocessedEventDates(),[day]);
    assert.equal(store.getEventsForDate(previousDay).length,1);
  } finally {store.close();}
  store=new SQLiteStore(root);
  try {assert.deepEqual(store.getUnprocessedEventDates(),[day]);assert.equal(store.getEventsForDate(day).length,1);}
  finally {store.close();}
});

test('a new tracker cannot count overlapping intervals after a wall-clock rollback',async t=>{
  const f=fixture(t); await f.sample('Code',0); await f.sample('Code'); f.tracker.stop();
  let tick,wall=start-10_000,mono=0;
  const monitor=new EventEmitter(); monitor.getSystemIdleTime=()=>0; monitor.getSystemIdleState=()=> 'active';
  const restarted=new ActiveWindowTracker(f.store,()=>true,{monitor,readActiveWindow:async()=>app('Code'),now:()=>wall,monotonicNow:()=>mono,setInterval:fn=>{tick=fn;return 1;},clearInterval:()=>{}});
  restarted.start();
  try { for(let i=0;i<5;i++){await tick();wall+=5000;mono+=5000;} }
  finally {restarted.stop();}
  const payload=await f.batch(); assert.equal(payload.totalTimeMs,10_000); assert.equal(payload.totalSwitches,0);
});

test('DST fold uses elapsed epoch time and local switch hour without doubling the duration',async t=>{
  const before=Date.parse('2026-10-25T00:59:55Z'); const f=fixture(t,before);
  await f.sample('Code',0); await f.sample('Spotify',10_000);
  const payload=await f.batch(dayOf(before));
  assert.equal(payload.totalTimeMs,10_000); assert.equal(payload.totalSwitches,1);
  assert.equal(payload.hourlySwitches[new Date(before+10_000).getHours()],1);
});

test('separate observed idle spans across an unknown gap cannot manufacture a five-minute break',()=>{
  const idle=(timestamp,durationMs)=>({eventType:'idle-span',timestamp,durationMs,appId:'idle',category:'productive',deviceType:'desktop'});
  assert.deepEqual(extractBreakEvents([idle(start,180000),idle(start+240000,180000)],Array(24).fill(0)),[]);
});

test('most-used-app history reports measured foreground durations, not switch-row durations',async t=>{
  const f=fixture(t); await f.sample('Code',0);
  for(let i=0;i<23;i++) await f.sample('Code');
  await f.sample('Spotify');
  for(let i=0;i<12;i++) await f.sample('Spotify');
  const history=f.store.getMostUsedApps('fixture-user',day);
  assert.deepEqual(history.map(row=>[row.appId,row.duration]),[[platformPrefix+'.vscode',2],[platformPrefix+'.spotify',1]]);
});

test('anonymous poll brackets include idle edges and retire on gaps, suspend, lock or stop',async t=>{
  const f=fixture(t), read=()=>f.tracker.readLiveTransitions();
  await f.sample('Code',0);
  assert.equal(read(),null);
  await f.sample('Spotify',5000.25,0,5000);
  await f.sample('Spotify',5000,60);
  await f.sample('Code');
  const first=read();
  assert.equal(first.source,'macos');
  assert.deepEqual(first.events.map(e=>[e.kind,e.basis,e.fromMonoMs,e.toMonoMs]),[
    ['app-switch','poll-bracket',100,5101],['became-idle','poll-bracket',5100,10101],
    ['became-active','poll-bracket',10100,15101],
  ]);
  assert.doesNotMatch(JSON.stringify(first),/Code|Spotify|appId|title|url/i);
  first.events[0].kind='corrupt';
  assert.equal(read().events[0].kind,'app-switch');
  await f.sample('Spotify',15000);
  assert.equal(read(),null);
  await f.sample('Code');
  assert.notEqual(read().streamId,first.streamId);
  for(const [off,on] of [['suspend','resume'],['lock-screen','unlock-screen']]){
    f.monitor.emit(off); assert.equal(read(),null); f.monitor.emit(on);
    await f.sample('Code');assert.equal(read(),null);
    await f.sample('Spotify');assert.equal(read().events.length,1);
  }
  f.tracker.stop();assert.equal(read(),null);
});

test('preview caps, ages out and resets independently of persistent metrics',()=>{
  const {LiveTransitionWindow}=require('../dist-electron/electron/main/liveTransitionWindow');
  const w=new LiveTransitionWindow('win32');
  for(let i=0;i<300;i++) w.record('tab-switch',i,i,i);
  const page=w.read(300,300);
  assert.equal(page.events.length,256);
  assert.equal(page.events[0].sequence,45);
  assert.equal(w.read(300300,300300),null);
  w.record('tab-switch',300301,300301,300301);
  assert.equal(w.read(300301,300300),null);
  w.record('app-switch',300302,301000,301000);
  assert.equal(w.read(305000,301001),null);
});
