const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { AccountLease } = require('../dist-electron/electron/main/accounts');
const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');

const DAY = 86400000, day = Date.UTC(2026, 11, 23);
const key = n => Buffer.alloc(32, n);
const ids = ['desk', 'second', 'third'];
const snapshot = (revision = 1, duration = 100, start = day, deviceId = 'desk') => ({
  version: 2, deviceId, deviceType: 'desktop',
  window: { startMs: start, endMs: start + DAY }, revision, clockUncertaintyMs: 0,
  spans: duration ? [{ startMs: start + 11, endMs: start + 11 + duration, state: 'active' }] : [],
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-replay-')), opened = [];
  let now = day, current = 'A';
  function open(index = 0, create = true, overrides = {}) {
    const owner = new AccountLease('A', ids[index], () => current);
    const dir = owner.databaseDirectory(root);
    const store = new SQLiteStore(dir, owner);
    opened.push(store);
    const config = {
      generation: String(index + 1).repeat(32), key: key(index + 1),
      peers: ids.map((deviceId, i) => ({ deviceId, deviceType: 'desktop',
        generation: String(i + 1).repeat(32), key: key(10 + i + index) })).filter(p => p.deviceId !== ids[index]),
      nowMs: () => now, isCurrent: () => true, acknowledgedCheckpoint: () => 0, ...overrides,
    };
    return { journal: store.openActivityReplay(config, create), store, owner, dbPath: path.join(dir,'cognitrack.db') };
  }
  t.after(() => { for (const s of opened) s.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { open, advance: n => { now += n * DAY; }, switchTo: uid => { current = uid; } };
}

test('lost receipt, restart, duplicate delivery and independent peer progress', async t => {
  const f = fixture(t), a = f.open(), b = f.open(1);
  a.journal.commit(1, [snapshot()]);
  const send = async packet => b.journal.receive('desk', packet);
  await assert.rejects(a.journal.flush('second', async packet => {
    assert.ok(!packet.includes(Buffer.from('active')));
    await send(packet);
    throw Error('network lost after commit');
  }));
  a.store.close(); b.store.close();
  const after = f.open(0, false).journal, other = f.open(1, false).journal;
  assert.equal(after.checkpoint(), 1);
  assert.equal(after.commit(1, [snapshot()]), false);
  assert.equal(await after.flush('second', async packet => other.receive('desk', packet)), 1);
  assert.equal(await after.flush('second', async () => assert.fail()), 0);
  assert.equal(after.pending('third').length, 1);
  assert.equal(other.pending('desk').length, 0);
  assert.equal(other.calculate(day, 0).observed, null);
});

test('late receipt, superseded packet, skipped remote revision and empty correction', async t => {
  const f = fixture(t), a = f.open().journal, b = f.open(1).journal, c = f.open(2).journal;
  b.commit(1, [snapshot(1, 30, day, 'second')]);
  c.commit(1, [snapshot(1, 40, day, 'third')]);
  await c.flush('second', async p => b.receive('third', p));
  a.commit(1, [snapshot()]);
  let stale;
  assert.equal(await a.flush('second', async p => {
    stale = p;
    const receipt = b.receive('desk', p);
    a.commit(2, [snapshot(2, 200)]);
    return receipt;
  }), 0);
  a.commit(3, [snapshot(3, 300)]);
  assert.equal(await a.flush('second', async p => b.receive('desk', p)), 1);
  assert.equal(b.receive('desk', stale), null);
  const result = b.calculate(day, 100);
  assert.deepEqual(result.observed.uniqueActiveTimeMs, { lower: 300, upper: 300 });
  assert.deepEqual(result.observed.deviceTimeMs, { lower: 370, upper: 370 });
  assert.deepEqual(f.open(1, false).journal.calculate(day, 100), result);
  a.commit(4, [snapshot(4, 0)]);
  assert.equal(await a.flush('second', async p => b.receive('desk', p)), 1);
  assert.equal(b.calculate(day, 100).observed, null);
});

test('multi-day correction rolls back both rows and checkpoint on manifest failure', t => {
  const { journal: j, dbPath } = fixture(t).open();
  const yesterday = snapshot(1, 100, day - DAY);
  const db = new Database(dbPath);
  try {
    db.exec("CREATE TRIGGER reject_batch BEFORE UPDATE ON replay_manifest BEGIN SELECT RAISE(ABORT,'injected'); END");
    assert.throws(() => j.commit(1, [snapshot(), yesterday]), /injected/);
    assert.equal(j.checkpoint(), 0);
    assert.deepEqual(j.pending('second'), []);
    assert.deepEqual(db.prepare('SELECT * FROM replay_days').all(), []);
    db.exec('DROP TRIGGER reject_batch');
    assert.equal(j.commit(1, [yesterday, snapshot()]), true);
    assert.equal(j.commit(1, [snapshot(), yesterday]), false);
    assert.throws(() => j.commit(1, [snapshot()]), /Checkpoint/);
    assert.throws(() => j.commit(3, [snapshot()]), /Checkpoint/);
    assert.throws(() => j.commit(2, [snapshot(3)]), /Skipped/);
    assert.throws(() => j.commit(2, [snapshot(), snapshot()]), /Duplicate/);
    assert.throws(() => j.commit(2, [snapshot(1, 999)]), /conflicting/);
    assert.throws(() => j.commit(2, [{ ...snapshot(), url: 'private' }]));
    assert.throws(() => j.commit(2, [{ ...snapshot(), deviceId: 'other' }]));
    assert.throws(() => j.commit(2, [snapshot(1, 20, day + DAY)]), /Future/);
    assert.equal(j.checkpoint(), 1);
    assert.deepEqual(db.prepare('SELECT * FROM activity_snapshots').all(), []);
    for (const { body } of db.prepare('SELECT body FROM replay_days').all()) {
      assert.ok(!body.includes(Buffer.from('active')));
    }
    db.exec('UPDATE replay_days SET body=zeroblob(70)');
    assert.throws(() => j.calculate(day, 0));
    assert.throws(() => j.commit(1, [snapshot(), yesterday]));
    assert.throws(() => j.commit(2, [snapshot(2)]));
    assert.equal(j.checkpoint(), 1);
  } finally { db.close(); }
});

test('authentication, wrong recipient, receipt replay and ownership fences', async t => {
  const f = fixture(t), a = f.open().journal, b = f.open(1).journal;
  a.commit(1, [snapshot()]);
  let old;
  await a.flush('second', async packet => {
    const bad = Buffer.from(packet);
    bad[bad.length - 1] ^= 1;
    assert.throws(() => b.receive('desk', bad));
    assert.throws(() => b.receive('third', packet));
    old = b.receive('desk', packet);
    return null;
  });
  await assert.rejects(a.flush('second', async () => old), /Mismatched/);
  assert.throws(() => f.open(0, false, { key: key(99) }));
  assert.throws(() => f.open(0, false, { generation: 'f'.repeat(32) }));
  await assert.rejects(a.flush('second', async packet => {
    const reply = b.receive('desk', packet);
    f.switchTo('other');
    return reply;
  }));
  assert.throws(() => a.checkpoint());
  f.switchTo('A');
  assert.equal(f.open(0, false).journal.pending('second').length, 1);
});

test('offline expiry survives wall rollback and erase cannot resurrect a generation', async t => {
  const f = fixture(t), a = f.open().journal, b = f.open(1).journal;
  a.commit(1, [snapshot()]);
  let old;
  await a.flush('second', async p => { old = p; return null; });
  f.advance(6);
  assert.equal(a.pending('second').length, 1);
  f.advance(1);
  assert.deepEqual(a.pending('second'), []);
  assert.equal(b.receive('desk', old), null);
  f.advance(-7);
  assert.equal(b.receive('desk', old), null);
  a.commit(2, [snapshot(2)]);
  assert.deepEqual(a.pending('second'), []);
  a.erase();
  assert.throws(() => a.checkpoint());
  assert.throws(() => f.open());
  const next = f.open(0, true, { generation: 'a'.repeat(32), key: key(33) }).journal;
  a.erase();
  assert.equal(next.checkpoint(), 0);
});

test('a process exit during a write leaves the previous pending day intact', t => {
  const f = fixture(t), a = f.open();
  a.journal.commit(1, [snapshot()]);
  a.store.close();
  const { spawnSync } = require('node:child_process');
  const program = `
    const Database = require('better-sqlite3');
    const { ActivityReplay } = require('./dist-electron/electron/main/activityReplay');
    const db = new Database(process.argv[1]);
    const j = new ActivityReplay(db, { uid:'A', deviceId:'desk', requireCurrent(){} }, {
      generation:'1'.repeat(32), key:Buffer.alloc(32,1),
      peers:['second','third'].map((deviceId,i)=>({deviceId,deviceType:'desktop',
        generation:String(i+2).repeat(32),key:Buffer.alloc(32,11+i)})),
      nowMs:()=> Number(process.argv[2]), isCurrent:()=>true, acknowledgedCheckpoint:()=>0
    },false);
    db.function('interrupt_write', () => process.exit(73));
    db.exec('CREATE TEMP TRIGGER fail BEFORE UPDATE ON replay_manifest BEGIN SELECT interrupt_write(); END');
    j.commit(2,[JSON.parse(process.argv[3])]);
  `;
  const child = spawnSync(process.execPath, ['-e', program, a.dbPath, String(day), JSON.stringify(snapshot(2, 300))],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 73, child.stderr);
  const after = f.open(0, false).journal;
  assert.equal(after.checkpoint(), 1);
  assert.deepEqual(after.pending('second'), [{ day, revision: 1 }]);
  assert.equal(after.commit(2, [snapshot(2, 300)]), true);
});

test('Flutter ciphertext and receipt fixture preserves overlap through correction and replay', t => {
  const { ReplayCipher, digest } = require('../dist-electron/electron/main/replayCipher');
  const data = require('./fixtures/replay-v1.json');
  const bytes = id => Buffer.from(data[id], 'base64');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-duplex-'));
  const owner = new AccountLease('paired.replay','desk', () => 'paired.replay');
  const store = new SQLiteStore(root, owner);
  t.after(() => { store.close(); fs.rmSync(root, {recursive:true,force:true}); });
  const local = { deviceId:'desk', deviceType:'desktop', generation:'1'.repeat(32), key:key(1) };
  const peer = { deviceId:'phone', deviceType:'phone', generation:'2'.repeat(32), key:key(11) };
  const j = store.openActivityReplay({ ...local, peers:[peer], nowMs:()=>day, isCurrent:()=>true, acknowledgedCheckpoint:()=>0 },true);
  const cipher = new ReplayCipher(owner.uid);
  assert.equal(cipher.open(peer.key, bytes('deskAck'), 'receipt', peer, local), digest(bytes('desk')));
  assert.throws(() => new ReplayCipher('other').open(peer.key, bytes('phoneRetry'), 'snapshot', peer, local));
  j.commit(1, [{...snapshot(), spans:[{ startMs:day+100, endMs:day+6100, state:'active' }]}]);
  assert.ok(j.receive('phone', bytes('phoneRetry')));
  assert.equal(j.calculate(day,0).observed.phoneDesktopOverlapMs.lower, 2000);
  assert.ok(j.receive('phone', bytes('correction')));
  assert.equal(j.receive('phone', bytes('phoneRetry')), null);
  const result = j.calculate(day,0).observed;
  assert.equal(result.phoneDesktopOverlapMs.lower, 1000);
  assert.equal(result.uniqueActiveTimeMs.upper, 10000);
});

test('overlapping drain requests share a send and another peer can progress', async t => {
  const f = fixture(t), a = f.open().journal, b = f.open(1).journal, c = f.open(2).journal;
  a.commit(1,[snapshot()]);
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const send = async packet => { calls++; await gate; return b.receive('desk',packet); };
  const first = a.flush('second',send), concurrent = a.flush('second',send);
  assert.equal(await a.flush('third',async p => c.receive('desk',p)), 1);
  release();
  await Promise.all([first, concurrent]);
  assert.equal(calls,1);
  assert.deepEqual(a.pending('second'),[]);
});

test('a producer high-water mark prevents resuming an older database copy', t => {
  const f = fixture(t), a = f.open();
  a.journal.commit(1, [snapshot()]);
  a.store.close();
  const backup = fs.readFileSync(a.dbPath);
  const b = f.open(0, false);
  b.journal.commit(2, [snapshot(2, 200)]);
  b.store.close();
  fs.writeFileSync(a.dbPath, backup);
  assert.throws(() => f.open(0, false, { acknowledgedCheckpoint: () => 2 }), /behind producer/);
});

test('enrollment revocation during delivery cannot acknowledge pending work', async t => {
  let valid = true;
  const f = fixture(t), a = f.open(0, true, { isCurrent: () => valid }).journal, b = f.open(1).journal;
  a.commit(1,[snapshot()]);
  await assert.rejects(a.flush('second',async packet => {
    const reply = b.receive('desk',packet);
    valid = false;
    return reply;
  }), /retired/);
  assert.throws(() => a.pending('second'), /retired/);
  assert.equal(f.open(0,false).journal.pending('second').length,1);
});

test('civil day joins UTC revisions once, survives restart and widens after withdrawal', async t => {
  const f = fixture(t), j = f.open().journal;
  const yesterday = day - DAY;
  const snapshots = id => [yesterday, day].map(d => ({
    ...snapshot(1, 1, d, id), version: 1,
    spans: [{ startMs: d, endMs: d + DAY, state: 'active' }],
  }));
  j.commit(1, snapshots('desk'));
  const read = journal => journal.calculateLocalDay('2026-12-23', 'Europe/Copenhagen', 100).integrity;
  assert.equal(read(j).metrics.uniqueActiveTimeMs.value, null);
  const a = f.open(1).journal, b = f.open(2).journal;
  a.commit(1, snapshots('second'));
  b.commit(1, snapshots('third'));
  await a.flush('desk', async packet => j.receive('second', packet));
  await b.flush('desk', async packet => j.receive('third', packet));
  const r = read(j);
  assert.deepEqual(r.jointCoverageMs, { lower: DAY, upper: DAY });
  assert.deepEqual(r.metrics.deviceTimeMs.value, { lower: 3 * DAY, upper: 3 * DAY });
  assert.equal(r.metrics.handoffCandidates.reason, 'partition-boundary');
  assert.deepEqual(read(f.open(0, false).journal), r);
  j.commit(2, [snapshot(2, 0, yesterday)]);
  assert.deepEqual(read(j).jointUnknownMs, {lower: 3600000, upper: 3600000});
  assert.equal(read(j).metrics.deviceTimeMs.availability, 'partial');
  assert.equal(read(j).partitions[0].sources[0].revision, 2);
  assert.equal(j.calculate(day, 100).integrity.jointUnknownMs.upper, 0);
});
