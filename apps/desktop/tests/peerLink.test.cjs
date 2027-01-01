const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { AccountLease } = require('../dist-electron/electron/main/accounts');
const { SQLiteStore } = require('../dist-electron/electron/main/sqliteStore');
const { DesktopLink } = require('../dist-electron/electron/main/desktopLink');
const { desktopVault } = require('../dist-electron/electron/main/desktopVault');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-link-'));
  const owner = new AccountLease('link-user', 'desk', () => 'link-user');
  const store = new SQLiteStore(root, owner);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let now = Date.UTC(2026, 0, 1);
  const vault = { read: () => vault.data, write: v => { vault.data = v; }, remove: () => { vault.data = undefined; } };
  const link = () => new DesktopLink(store, owner, vault, () => now, () => 0);
  return { root, store, owner, link, vault, advance: n => { now += n; } };
}

test('single-use public invite expires, cancels and cannot authorize another account', t => {
  const f = fixture(t), a = f.link();
  const offer = a.invite();
  assert.ok(!offer.includes('link-user'));
  assert.notEqual(a.invite(), offer);
  a.cancel();
  assert.throws(() => a.confirmInPerson('[]'));
  a.invite();
  f.advance(120000);
  assert.throws(() => a.confirmInPerson('[]'), /expired/);
  assert.throws(() => a.confirmInPerson('[]'), /No invitation/);
  assert.throws(() => a.resume());
  assert.equal(f.vault.data, undefined);
  const other = new AccountLease('other', 'desk', () => 'other');
  assert.throws(() => new DesktopLink(f.store, other, f.vault, Date.now, () => 0));
  f.owner.revoke();
  assert.throws(() => a.invite());
});

const crypto = require('node:crypto');
const { digest, encode, ReplayCipher } = require('../dist-electron/electron/main/replayCipher');
function answer(offer, uid = 'link-user') {
  const [, deskId, deskGen, deskKey] = JSON.parse(offer);
  const keys = crypto.generateKeyPairSync('x25519');
  const pub = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const gen = crypto.randomBytes(16).toString('hex');
  const shared = crypto.diffieHellman({
    privateKey: keys.privateKey, publicKey: crypto.createPublicKey({
      format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(deskKey, 'base64').toString('base64url') },
    })
  });
  const material = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(digest(offer), 'hex'),
    encode(['ct-pair-1', digest(uid), offer, 'phone', gen, pub]), 64));
  const proof = label => crypto.createHmac('sha256', material.subarray(32)).update(label).digest('base64');
  const key = material.subarray(0, 32);
  return {
    message: JSON.stringify(['ct-answer-1', 'phone', gen, pub, proof('phone')]), proof: proof('desktop'), key,
    desk: { deviceId: deskId, deviceType: 'desktop', generation: deskGen, key },
    phone: { deviceId: 'phone', deviceType: 'phone', generation: gen, key },
  };
}
function pair(a) {
  const b = answer(a.invite());
  assert.equal(a.confirmInPerson(b.message), b.proof);
  return b;
}

test('wrong account, changed response, superseded offer and reused proof cannot enroll', t => {
  const f = fixture(t), a = f.link();
  const prior = answer(a.invite());
  a.invite();
  assert.throws(() => a.confirmInPerson(prior.message));
  assert.throws(() => a.confirmInPerson(answer(a.invite(), 'wrong').message));
  const altered = answer(a.invite()).message.replace('"phone"', '"other"');
  assert.throws(() => a.confirmInPerson(altered));
  assert.equal(f.vault.data, undefined);
  const b = pair(a);
  assert.throws(() => a.confirmInPerson(b.message));
  assert.throws(() => a.invite());
  assert.ok(!b.message.includes(b.key.toString('base64')));
  assert.equal(JSON.parse(f.vault.data).pairKey, b.key.toString('base64'));
});

test('retry interrupted activation and deletion, reject restored keys and rotate via fresh pairing', t => {
  const f = fixture(t), a = f.link(), save = f.vault.write, remove = f.vault.remove;
  f.vault.write = s => { if (JSON.parse(s).phase === 'ready') throw Error('interrupted'); save(s); };
  assert.throws(() => pair(a), /interrupted/);
  const pending = f.vault.data;
  assert.equal(JSON.parse(pending).phase, 'pending');
  f.vault.write = save;
  const b = f.link(), old = b.resume();
  const ready = f.vault.data;
  assert.equal(old.replay.checkpoint(), 0);
  f.vault.remove = () => { throw Error('locked'); };
  assert.throws(() => b.unpair(), /locked/);
  assert.throws(() => f.link().resume());
  assert.throws(() => old.replay.checkpoint());
  f.vault.remove = remove;
  f.link().unpair();
  assert.equal(f.vault.data, undefined);
  for (const record of [pending, ready]) {
    f.vault.data = record;
    assert.throws(() => f.link().resume(), /retired/);
  }
  remove();
  pair(b);
  for (const prop of ['localKey', 'pairKey', 'generation', 'peerGeneration']) {
    assert.notEqual(JSON.parse(ready)[prop], JSON.parse(f.vault.data)[prop]);
  }
  assert.throws(() => old.replay.checkpoint());
});

test('pre-setup interruption is recoverable and a different account cannot load the vault', t => {
  const f = fixture(t), a = f.link(), save = f.vault.write;
  f.vault.write = s => { save(s); throw Error('after first write'); };
  assert.throws(() => pair(a), /first write/);
  f.vault.write = save;
  const original = f.vault.data;
  f.vault.data = JSON.stringify({ ...JSON.parse(original), scope: 'wrong' });
  assert.throws(() => f.link().resume());
  f.vault.data = original;
  assert.equal(f.link().resume().replay.checkpoint(), 0);
});

test('OS storage refuses locked or unsupported backends and only writes sealed bytes', t => {
  const f = fixture(t);
  let available = false;
  const os = {
    isEncryptionAvailable: () => available, encryptString: () => Buffer.from('sealed'),
    decryptString: bytes => { assert.equal(bytes.toString(), 'sealed'); return 'record'; }
  };
  const v = desktopVault(f.owner, f.root, os, 'darwin');
  assert.throws(() => v.write('record'));
  available = true;
  assert.throws(() => desktopVault(f.owner, f.root, os, 'linux').write('record'));
  v.write('record');
  assert.equal(v.read(), 'record');
  const dir = f.owner.databaseDirectory(f.root);
  assert.deepEqual(fs.readdirSync(dir), ['peer-v1.bin']);
  v.remove();
  assert.equal(v.read(), undefined);
  f.owner.revoke();
  assert.throws(() => v.read());
});

test('refuse public, wildcard and DNS listeners, reject oversized or unauthenticated frames', async t => {
  const f = fixture(t), a = f.link();
  pair(a);
  const handle = a.resume();
  for (const host of ['0.0.0.0', '::', 'localhost', '172.32.0.1', '192.0.2.1']) {
    await assert.rejects(handle.listenOnce(host));
  }
  for (const size of [0, 0xffffffff]) {
    const listener = await handle.listenOnce('127.0.0.1');
    assert.throws(() => handle.listenOnce('127.0.0.1'));
    const socket = net.connect(listener.port, '127.0.0.1');
    socket.on('error', () => { });
    const seen = [];
    socket.on('data', bytes => {
      seen.push(bytes);
      const frame = Buffer.alloc(65);
      frame.writeUInt32BE(size, 32);
      socket.write(frame);
    });
    await assert.rejects(listener.completion);
    socket.destroy();
    assert.equal(Buffer.concat(seen).length, 32);
  }
  const listener = await handle.listenOnce('127.0.0.1');
  a.unpair();
  await assert.rejects(listener.completion);
  assert.throws(() => handle.listenOnce('127.0.0.1'));
});

test('replay of a prior connection hello cannot unlock a second session', async t => {
  const f = fixture(t), a = f.link(), b = pair(a);
  const handle = a.resume();
  const cipher = new ReplayCipher('link-user'), client = crypto.randomBytes(32);
  let old;
  for (let i = 0; i < 2; i++) {
    const listener = await handle.listenOnce('127.0.0.1');
    const socket = net.connect(listener.port, '127.0.0.1');
    const seen = [];
    socket.on('error', () => { });
    socket.on('data', bytes => {
      seen.push(bytes);
      const data = Buffer.concat(seen);
      if (data.length === 32) {
        old ??= cipher.seal(b.key, 0, 'link-v1', b.phone, b.desk,
          [data.toString('hex'), client.toString('hex'), 0, digest(Buffer.alloc(0))]);
        socket.write(Buffer.concat([client, Buffer.alloc(4), old]));
      } else if (data.length >= 65) socket.destroy();
    });
    await assert.rejects(listener.completion);
    socket.destroy();
    assert.equal(Buffer.concat(seen).length, i === 0 ? 65 : 32);
  }
});

test('cancelled provisioning before SQLite setup also leaves a retirement fence', t => {
  const f = fixture(t), a = f.link(), save = f.vault.write;
  f.vault.write = s => { save(s); throw Error('power loss'); };
  assert.throws(() => pair(a), /power loss/);
  const old = f.vault.data;
  f.vault.write = save;
  a.unpair();
  f.vault.data = old;
  assert.throws(() => f.link().resume(), /retired/);
});

test('closing a link invalidates old delivery handles without deleting pending work', t => {
  const a = fixture(t).link();
  pair(a);
  const prior = a.resume();
  a.close();
  assert.throws(() => prior.replay.checkpoint());
  assert.equal(a.resume().replay.checkpoint(), 0);
});
