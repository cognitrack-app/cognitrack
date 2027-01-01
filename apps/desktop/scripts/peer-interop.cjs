// Launched by the mobile tool/peer_interop_test.dart harness. Only the public
// pairing messages and test assertions use stdio. Activity travels over TCP.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createInterface } = require('node:readline');
const { AccountLease } = require('../dist-electron/electron/main/accounts');
const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');
const { DesktopLink } = require('../dist-electron/electron/main/desktopLink');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-duplex-'));
const owner = new AccountLease('peer-test', 'desk', () => 'peer-test');
const vault = { read: () => vault.data, write: v => { vault.data = v; }, remove: () => { vault.data = undefined; } };
const day = Date.UTC(2026, 0, 1);
const inputs = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
let store, link;
function open() {
  store = new SQLiteStore(root, owner);
  link = new DesktopLink(store, owner, vault, () => day, () => 0);
}
// Interrupt only the synthetic loopback connection. The proxy has no keys.
// Each side sends a 32-byte challenge and a 33-byte empty control frame.
async function interrupt(pair, loseReceipt) {
  const net = require('node:net');
  const target = await pair.listenOnce('127.0.0.1');
  const relay = net.createServer(phone => {
    relay.close();
    const desk = net.connect(target.port, '127.0.0.1');
    function stop() { desk.destroy(); phone.destroy(); }
    desk.on('error', stop).on('close', stop);
    phone.on('error', stop).on('close', stop);
    let fromDesk = 0, fromPhone = 0;
    desk.on('data', bytes => {
      const end = fromDesk + bytes.length;
      // Drop the reply after the SQLite commit. Never forward a partial receipt.
      if (loseReceipt && end > 65) return stop();
      fromDesk = end;
      phone.write(bytes);
    });
    phone.on('data', bytes => {
      const end = fromPhone + bytes.length;
      if (!loseReceipt && fromPhone <= 98 && end > 98) {
        bytes[98 - fromPhone] ^= 1; // first byte after the snapshot header
      }
      fromPhone = end;
      desk.write(bytes);
    });
  });
  await new Promise((resolve, reject) => relay.on('error', reject).listen(0, '127.0.0.1', resolve));
  output(relay.address().port);
  await assert.rejects(target.completion, /exchange failed/);
  const observed = pair.replay.calculate(day, 0).observed;
  if (loseReceipt) assert.equal(observed.phoneDesktopOverlapMs.upper, 2000);
  else assert.equal(observed, null);
  assert.equal(pair.replay.pending('phone').length, 1);
}

async function run() {
  open();
  output(link.invite());
  output(link.confirmInPerson((await inputs.next()).value));
  let pair = link.resume();
  pair.replay.commit(1, [{
    deviceId: 'desk', deviceType: 'desktop', version: 2, revision: 1,
    window: { startMs: day, endMs: day + 86400000 }, clockUncertaintyMs: 0,
    spans: [{ state: 'active', startMs: day + 100, endMs: day + 6100 }]
  }]);
  await interrupt(pair, false);
  await interrupt(pair, true);
  link.close();
  store.close();
  open();
  pair = link.resume();
  for (const [sent, received, overlap] of [[1, 1, 2000], [0, 1, 1000], [0, 0, 1000]]) {
    const listener = await pair.listenOnce('127.0.0.1');
    output(listener.port);
    assert.deepEqual(await listener.completion, { sent, received });
    const result = pair.replay.calculate(day, 0);
    assert.equal(result.observed.phoneDesktopOverlapMs.upper, overlap);
    assert.equal(result.observed.uniqueActiveTimeMs.lower, 10000);
    output(result);
    link.close();
    store.close();
    open();
    pair = link.resume();
  }
  link.unpair();
  assert.throws(() => pair.replay.checkpoint());
  output('retired');
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  link?.close();
  store?.close();
  process.stdin.destroy();
  fs.rmSync(root, { recursive: true, force: true });
});
