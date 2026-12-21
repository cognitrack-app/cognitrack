const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function exerciseStorage(profile) {
  const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');
  const { openDesktopSync } = require('../dist-electron/electron/main/desktopSync');
  const { processBatch } = require('../dist-electron/electron/main/batchProcessor');

  const fixtureDirectory = path.join(profile, 'synthetic');
  const store = new SQLiteStore(fixtureDirectory);
  const day = '2026-04-19';
  const date = new Date(2026, 3, 19, 9).getTime();
  const writes = [];
  const writer = async (...args) => { writes.push(args); };
  let connection = openDesktopSync(fixtureDirectory, {
    writeSessionFn: writer,
    getOnlineStatus: () => false,
  });
  try {
    store.insertEvent({
      timestamp: date, appId: 'fixture.code', category: 'productive', eventType: 'switch',
      deviceType: 'desktop', durationMs: 60000,
    });
    await processBatch(store, connection.engine, 'fixture-user', 'fixture-device', null, null, day);
    assert.equal(store.getDailyMetrics(day).totalSwitches, 1);
    assert.equal(connection.engine.getPendingCount(), 1);
    assert.equal(writes.length, 0);
    connection.close();
    connection = openDesktopSync(fixtureDirectory, { writeSessionFn: writer });
    assert.equal(connection.engine.getPendingCount(), 1);
    await connection.engine.flush();
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0], 'fixture-user');
    assert.equal(writes[0][1], day);
    assert.equal(writes[0][2], 'fixture-device');
    assert.equal(writes[0][3].totalSwitches, 1);
    assert.equal(connection.engine.getSyncedCount(), 1);
    console.log('[smoke] Real desktop SQLite -> batch -> durable queue -> injected writer passed');
  } finally {
    connection.close();
    store.close();
  }
}

module.exports = { exerciseStorage };

if (require.main === module) {
  // Electron's embedded Node runtime exercises the real Electron ABI without
  // a display server. No application profile or network credentials are used.
  assert.equal(require('../dist-electron/firebase-config.json').FIREBASE_PROJECT_ID, 'demo-cognitrack');
  require('../dist-electron/electron/main/loadFirebaseConfig');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cognitrack-storage-'));
  exerciseStorage(profile).catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => fs.rmSync(profile, { recursive: true, force: true }));
}
