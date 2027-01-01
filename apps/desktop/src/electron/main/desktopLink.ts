import {
  createHmac, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, timingSafeEqual, type KeyObject
} from 'node:crypto';
import type { AccountLease } from './accounts';
import { desktopVault, type DesktopVault } from './desktopVault';
import { digest, encode, type ReplayDevice } from './replayCipher';
import type { SQLiteStore } from './sqliteStore';
import { PeerListener } from './peerListener';

const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const generation = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
function key(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length !== 44) throw new Error('Invalid key');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) throw new Error('Invalid key');
  return bytes;
}

interface Invitation {
  offer: string;
  generation: string;
  expires: number;
  privateKey: KeyObject;
}

interface Enrollment {
  scope: string;
  generation: string;
  localKey: string;
  peerId: string;
  peerGeneration: string;
  pairKey: string;
  phase: 'pending' | 'ready' | 'retiring';
}

/** One explicit two-device enrollment per account store. The offer and answer
 * must both be transferred in person, never accepted from a network socket. */
export class DesktopLink {
  private lifetime = 0;
  private pending?: Invitation;
  private listener?: PeerListener;
  private readonly scope: string;

  static forAccount(store: SQLiteStore, owner: AccountLease, profile: string,
    nowMs: () => number, acknowledged: (generation: string) => number) {
    // Resolve only in Electron's main process when the caller explicitly opts in.
    const { safeStorage } = require('electron') as typeof import('electron');
    return new DesktopLink(store, owner, desktopVault(owner, profile, safeStorage), nowMs, acknowledged);
  }

  constructor(private readonly store: SQLiteStore, private readonly owner: AccountLease,
    private readonly vault: DesktopVault, private readonly nowMs: () => number,
    private readonly acknowledged: (generation: string) => number) {
    store.requireLinkOwner(owner);
    if (!id(owner.deviceId)) throw new Error('Invalid installation');
    this.scope = digest(encode(['ct-link-1', owner.uid, owner.deviceId]));
  }

  private read(): Enrollment | undefined {
    this.owner.requireCurrent();
    const raw = this.vault.read();
    if (raw === undefined) return;
    if (raw.length > 1024) throw new Error('Invalid device enrollment');
    let e: Enrollment;
    try { e = JSON.parse(raw); }
    catch { throw new Error('Invalid device enrollment'); }
    if (e?.scope !== this.scope || !generation(e.generation) || !generation(e.peerGeneration) ||
      e.generation === e.peerGeneration || !id(e.peerId) || e.peerId === this.owner.deviceId ||
      !['pending', 'ready', 'retiring'].includes(e.phase) || key(e.localKey).equals(key(e.pairKey))) {
      throw new Error('Invalid device enrollment');
    }
    return e;
  }

  private save(e: Enrollment) {
    const raw = JSON.stringify(e);
    this.owner.requireCurrent();
    this.vault.write(raw);
    if (this.vault.read() !== raw) throw new Error('Enrollment write failed');
  }

  invite(): string {
    this.cancel();
    if (this.read()) throw new Error('Already enrolled');
    const { privateKey, publicKey } = generateKeyPairSync('x25519');
    const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
    const generation = randomBytes(16).toString('hex');
    const expires = this.nowMs() + 120_000;
    if (!Number.isSafeInteger(expires) || expires < 120_000) throw new Error('Invalid pairing clock');
    const offer = JSON.stringify(['ct-link-1', this.owner.deviceId, generation, pub, expires]);
    this.pending = { offer, privateKey, generation, expires };
    return offer;
  }

  cancel() { this.pending = undefined; }

  confirmInPerson(answer: string): string {
    const p = this.pending;
    this.cancel(); // consume even on malformed input
    if (!p || this.read()) throw new Error('No invitation');
    const now = this.nowMs();
    if (!Number.isSafeInteger(now) || now >= p.expires || now < p.expires - 120_000) {
      throw new Error('Invitation expired');
    }
    if (typeof answer !== 'string' || answer.length > 512) throw new Error('Invalid answer');
    const data = JSON.parse(answer);
    if (!Array.isArray(data) || data.length !== 5 || JSON.stringify(data) !== answer ||
      data[0] !== 'ct-answer-1' || !id(data[1]) || data[1] === this.owner.deviceId ||
      !generation(data[2]) || data[2] === p.generation) throw new Error('Invalid answer');
    const [, peerId, peerGeneration, pub, proof] = data;
    const publicKey = createPublicKey({
      format: 'jwk', key: {
        kty: 'OKP', crv: 'X25519', x: key(pub).toString('base64url'),
      }
    });
    const secret = diffieHellman({ privateKey: p.privateKey, publicKey });
    if (secret.equals(Buffer.alloc(32))) throw new Error('Invalid public key');
    const info = encode(['ct-pair-1', digest(this.owner.uid), p.offer, peerId, peerGeneration, pub]);
    const material = Buffer.from(hkdfSync('sha256', secret, Buffer.from(digest(p.offer), 'hex'), info, 64));
    const mac = (side: string) => createHmac('sha256', material.subarray(32)).update(side).digest();
    if (!timingSafeEqual(mac('phone'), key(proof))) throw new Error('Pairing verification failed');
    this.save({
      scope: this.scope, generation: p.generation, localKey: randomBytes(32).toString('base64'),
      peerId, peerGeneration, pairKey: material.subarray(0, 32).toString('base64'), phase: 'pending'
    });
    this.resume();
    return mac('desktop').toString('base64');
  }

  resume() {
    const e = this.read();
    if (!e || e.phase === 'retiring') throw new Error('No active enrollment');
    const local: ReplayDevice = {
      deviceId: this.owner.deviceId, deviceType: 'desktop',
      generation: e.generation, key: key(e.localKey)
    };
    const peer: ReplayDevice = {
      deviceId: e.peerId, deviceType: 'phone',
      generation: e.peerGeneration, key: key(e.pairKey)
    };
    const lifetime = this.lifetime;
    const replay = this.store.openActivityReplay({
      generation: local.generation, key: local.key, peers: [peer], nowMs: this.nowMs,
      isCurrent: () => this.lifetime === lifetime && this.owner.isCurrent(),
      acknowledgedCheckpoint: () => this.acknowledged(e.generation),
    }, e.phase === 'pending' ? 'provision' : false);
    if (e.phase === 'pending') this.save({ ...e, phase: 'ready' });
    return {
      replay,
      listenOnce: (host: string, port = 0) => {
        replay.checkpoint(); // also checks the generation fence on old handles
        if (this.listener?.active) throw new Error('Already listening');
        const listener = new PeerListener(replay, this.owner, local, peer);
        this.listener = listener;
        return listener.listen(host, port);
      },
    };
  }

  close() {
    this.lifetime++;
    this.cancel();
    this.listener?.close();
  }

  unpair() {
    this.close();
    const e = this.read();
    if (!e) return;
    this.save({ ...e, phase: 'retiring' });
    this.store.retireReplay(this.owner, e.generation);
    this.vault.remove();
    if (this.read()) throw new Error('Enrollment removal failed');
  }
}
