const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { AccountLease, openAccountStorage } = require('../dist-electron/electron/main/accounts');
const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');

const day = Date.UTC(2026, 11, 23);
const dayMs = 86400000;
function snapshot(revision = 1, duration = 100, windowStart = day) {
  return { version: 1, deviceId: 'desk-A', deviceType: 'desktop',
    window: { startMs: windowStart, endMs: windowStart + dayMs }, revision,
    clockUncertaintyMs: null, spans: [{ startMs: windowStart + 10, endMs: windowStart + 10 + duration, state: 'active' }] };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cognitrack-timeline-'));
  let current = 'A';
  const resources = [];
  const open = (uid = 'A', device = 'desk-A') => {
    current = uid;
    const lease = new AccountLease(uid, device, () => current);
    const resource = openAccountStorage(root, lease, {
      online: () => false,
      writeSession: async () => { throw new Error('timeline must remain local'); },
    });
    resources.push(resource);
    return resource;
  };
  t.after(() => { resources.reverse().forEach(r => r.close()); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, open };
}

test('snapshot and pending revision survive restart; exact replay after acknowledgement stays acknowledged', t => {
  const f = fixture(t);
  const a = f.open();
  a.store.activityTimeline.commit(snapshot());
  assert.deepEqual(a.store.activityTimeline.pending(), [snapshot()]);
  a.close();
  const b = f.open();
  assert.deepEqual(b.store.activityTimeline.get(day), snapshot());
  assert.deepEqual(b.store.activityTimeline.pending(), [snapshot()]);
  assert.equal(b.store.activityTimeline.acknowledge(day, 1), true);
  b.store.activityTimeline.commit(snapshot());
  assert.deepEqual(b.store.activityTimeline.pending(), []);
  b.close();
  assert.deepEqual(f.open().store.activityTimeline.pending(), []);
});

test('stale ack cannot clear a newer snapshot; revision gaps and conflicting or stale writes cannot replace it', t => {
  const j = fixture(t).open().store.activityTimeline;
  assert.throws(() => j.commit(snapshot(2)));
  j.commit(snapshot());
  j.commit(snapshot(2, 200));
  assert.equal(j.acknowledge(day, 1), false);
  assert.throws(() => j.commit(snapshot(2, 300)));
  assert.throws(() => j.commit(snapshot(1)));
  assert.throws(() => j.commit(snapshot(4)));
  assert.deepEqual(j.pending(), [snapshot(2, 200)]);
  assert.equal(j.acknowledge(day, 2), true);
  assert.deepEqual(j.get(day), snapshot(2, 200));
});

test('reject invalid, unowned and overlapping non-UTC windows without changing local state', t => {
  const f = fixture(t), a = f.open(), j = a.store.activityTimeline;
  assert.throws(() => j.commit({ ...snapshot(), deviceId: 'desk-B' }));
  assert.throws(() => j.commit({ ...snapshot(), deviceType: 'phone' }));
  assert.throws(() => j.commit({ ...snapshot(), spans: [{ ...snapshot().spans[0], appId: 'private' }] }));
  assert.throws(() => j.commit(snapshot(1, 100, day + 1)));
  assert.throws(() => j.pending(0));
  assert.deepEqual(j.pending(), []);
  j.commit(snapshot());
  const b = f.open('B');
  assert.deepEqual(b.store.activityTimeline.pending(), []);
  assert.throws(() => j.get(day));
  assert.throws(() => j.commit(snapshot(2)));
  assert.throws(() => j.acknowledge(day, 1));
  assert.throws(() => j.pending());
  const unowned = new SQLiteStore(path.join(f.root, 'legacy'));
  try { assert.throws(() => unowned.activityTimeline); } finally { unowned.close(); }
});

test('pending pages follow UTC order and do not duplicate revisions', t => {
  const j = fixture(t).open().store.activityTimeline;
  j.commit(snapshot(1, 100, day + dayMs));
  j.commit(snapshot());
  assert.deepEqual(j.pending(1), [snapshot()]);
  assert.equal(j.acknowledge(day, 1), true);
  assert.deepEqual(j.pending(1), [snapshot(1, 100, day + dayMs)]);
});

test('existing database opens with unchanged legacy records and new empty journal', t => {
  const f = fixture(t), a = f.open();
  a.store.insertEvent({ timestamp: day + 10, durationMs: 100, appId: 'fixture', category: 'productive', eventType: 'active', deviceType: 'desktop' });
  const dir = a.lease.databaseDirectory(f.root);
  a.close();
  // Simulate pre-5B schema: remove only the newly added table.
  const db = new Database(path.join(dir, 'cognitrack.db'));
  db.exec('DROP TABLE IF EXISTS activity_snapshots');
  db.close();
  const b = f.open();
  assert.equal(b.store.getLatestCaptureEnd(), day + 110);
  assert.deepEqual(b.store.activityTimeline.pending(), []);
  b.store.activityTimeline.commit(snapshot());
  assert.equal(b.store.getLatestCaptureEnd(), day + 110);
});

test('corrupted prior revision is not silently replaced', t => {
  const f = fixture(t), a = f.open(), j = a.store.activityTimeline;
  j.commit(snapshot());
  const db = new Database(path.join(a.lease.databaseDirectory(f.root), 'cognitrack.db'));
  try {
    db.prepare('UPDATE activity_snapshots SET payload_json=?').run(JSON.stringify(snapshot(2)));
    assert.throws(() => j.commit(snapshot(2)));
    assert.equal(db.prepare('SELECT revision FROM activity_snapshots').get().revision, 1);
  } finally { db.close(); }
});

test('a failed SQL write preserves the previous pending payload', t => {
  const f = fixture(t), a = f.open(), j = a.store.activityTimeline;
  j.commit(snapshot());
  const db = new Database(path.join(a.lease.databaseDirectory(f.root), 'cognitrack.db'));
  try {
    db.exec("CREATE TRIGGER reject_revision BEFORE INSERT ON activity_snapshots WHEN NEW.revision=2 BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    assert.throws(() => j.commit(snapshot(2, 200)));
    assert.deepEqual(j.pending(), [snapshot()]);
    db.exec('DROP TRIGGER reject_revision');
    j.commit(snapshot(2, 200));
    assert.deepEqual(j.pending(), [snapshot(2, 200)]);
  } finally { db.close(); }
});

test('v2 independent brackets survive restart, including adjacent-window evidence', t => {
  const f=fixture(t), a=f.open();
  a.store.activityTimeline.commit(snapshot());
  const next={...snapshot(2),version:2,clockUncertaintyMs:10,spans:[
    {startMs:day-20,endMs:day,state:'active'},
    {startMs:day+10,endMs:day+110,state:'active'},
    {startMs:day+110,endMs:day+210,state:'active'},
  ]};
  assert.deepEqual(a.store.activityTimeline.commit(next),next);
  a.close();
  const j=f.open().store.activityTimeline;
  assert.deepEqual(j.get(day),next);
  assert.equal(j.acknowledge(day,2),true);
  assert.deepEqual(j.commit(next),next);
  assert.deepEqual(j.pending(),[]);
  assert.throws(()=>j.commit({...next,version:1}));
});
