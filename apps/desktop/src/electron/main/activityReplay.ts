import type Database from 'better-sqlite3';
import { aggregateActivityTimeline, applyActivitySnapshot, parseActivitySnapshot,
  localDayWindow, measureActivityTimeline, measureLocalDay, type ActivitySnapshot, type MeasuredTimeline } from '@cognitrack/shared';
import { digest, encode, identity, ReplayCipher, type ReplayDevice } from './replayCipher';
import type { TimelineOwner } from './activitySnapshotJournal';

export interface ReplayConfig {
  generation: string;
  /** Separate local storage key and one distinct key per enrolled peer. */
  key: Uint8Array;
  peers: ReplayDevice[];
  nowMs(): number;
  isCurrent(): boolean;
  /** Last native acknowledgement held independently of the replay database. */
  acknowledgedCheckpoint(): number;
}

interface Entry {
  deviceId: string;
  day: number;
  revision: number;
  acknowledged: string[];
}
interface Manifest {
  today: number;
  checkpoint: number;
  batch: string;
  entries: Entry[];
}

const MANIFEST_SCHEMA = 'CREATE TABLE IF NOT EXISTS replay_manifest (generation TEXT PRIMARY KEY, body BLOB)';
const DAY = 86_400_000;
const RETENTION_OFFSET = 6 * DAY; // today and six preceding UTC partitions
function windowFor(day: number) {
  if (!Number.isSafeInteger(day) || day % DAY || day < 0 || day + DAY > 253402300799999) {
    throw new Error('Invalid UTC day');
  }
  return { startMs: day, endMs: day + DAY };
}

function snapshotFor(device: ReplayDevice, value: unknown): ActivitySnapshot {
  const s = parseActivitySnapshot(value);
  if (s.deviceId !== device.deviceId || s.deviceType !== device.deviceType ||
      s.window.endMs !== windowFor(s.window.startMs).endMs) throw new Error('Unexpected snapshot scope');
  return s;
}

/** Explicit opt-in only. One fixed enrollment per account database. The
 * encrypted manifest is the checkpoint, active revision index and outbox.
 * Its transaction includes every affected day. No network calls under lock. */
export class ActivityReplay {
  private readonly cipher: ReplayCipher;
  private readonly local: ReplayDevice;
  private readonly devices: ReplayDevice[];
  private readonly roster: string[][];
  private readonly inflight = new Map<string, Promise<number>>();
  private readonly acknowledgedCheckpoint: () => number;
  private readonly nowMs: () => number;
  private readonly isCurrent: () => boolean;

  constructor(private readonly db: Database.Database, private readonly owner: TimelineOwner,
      config: ReplayConfig, initialize: boolean | 'provision') {
    if (!owner.uid) throw new Error('Missing account');
    this.cipher = new ReplayCipher(owner.uid);
    this.acknowledgedCheckpoint = config.acknowledgedCheckpoint;
    this.nowMs = config.nowMs;
    this.isCurrent = config.isCurrent;
    this.check();
    const local: ReplayDevice = { deviceId: owner.deviceId, deviceType: 'desktop',
      key: config.key, generation: config.generation };
    this.devices = [local, ...config.peers].map(d => {
      if (!(d.key instanceof Uint8Array) || d.key.length !== 32 ||
          typeof d.generation !== 'string' || !/^[0-9a-f]{32}$/.test(d.generation)) {
        throw new Error('Invalid replay enrollment');
      }
      return { ...d, key: Buffer.from(d.key) };
    });
    this.local = this.devices[0];
    this.devices.sort((a, b) => a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0);
    aggregateActivityTimeline(windowFor(0), this.registry(), [], 0);
    if (new Set(this.devices.map(d => digest(d.key))).size !== this.devices.length) {
      throw new Error('Replay keys must be distinct');
    }
    this.roster = this.devices.map(d => [...identity(d), digest(d.key)]);
    this.db.transaction(() => {
      this.db.exec(`
        ${MANIFEST_SCHEMA};
        CREATE TABLE IF NOT EXISTS replay_days (
          device TEXT NOT NULL, day INTEGER NOT NULL, body BLOB NOT NULL,
          PRIMARY KEY(device, day)
        );
      `);
      // Resume a vault write interrupted between SQLite setup and activation.
      // Never recreate an established or retired generation.
      if (initialize === true || (initialize === 'provision' &&
          !db.prepare('SELECT 1 FROM replay_manifest WHERE generation=?').get(this.local.generation))) {
        if (db.prepare('SELECT 1 FROM replay_manifest WHERE body IS NOT NULL').get() ||
            db.prepare('SELECT 1 FROM replay_days').get()) throw new Error('Replay already initialized');
        db.prepare('INSERT INTO replay_manifest VALUES (?, ?)').run(this.local.generation,
          this.seal({ today: this.today(), checkpoint: 0, batch: '', entries: [] }));
      }
      this.checkpoint();
    }).immediate();
  }

  private registry() {
    return this.devices.map(({ deviceId, deviceType }) => ({ deviceId, deviceType }));
  }

  private check() {
    this.owner.requireCurrent();
    if (!this.isCurrent()) throw new Error('Replay enrollment retired');
  }

  private today() {
    const now = this.nowMs();
    if (!Number.isSafeInteger(now)) throw new Error('Missing trusted UTC time');
    return windowFor(Math.floor(now / DAY) * DAY).startMs;
  }

  private peer(id: string) {
    const peer = this.devices.find(d => d.deviceId === id);
    if (!peer || peer === this.local) throw new Error('Unexpected replay peer');
    return peer;
  }

  private seal(m: Manifest) {
    return this.cipher.seal(this.local.key, m, 'manifest', this.local, this.local, this.roster);
  }

  private transaction<T>(fn: (m: Manifest) => T): T {
    this.check();
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT body FROM replay_manifest WHERE generation=?')
        .get(this.local.generation) as { body: Buffer | null } | undefined;
      if (!row?.body) throw new Error('Missing or retired replay generation');
      const m = this.cipher.open(this.local.key, row.body, 'manifest', this.local, this.local, this.roster) as Manifest;
      const floor = this.acknowledgedCheckpoint();
      if (!Number.isSafeInteger(floor) || floor < 0 || floor > m.checkpoint) {
        throw new Error('Replay database behind producer checkpoint');
      }
      const before = JSON.stringify(m);
      const today = this.today();
      if (today > m.today) {
        m.today = today;
        m.entries = m.entries.filter(e => e.day >= today - RETENTION_OFFSET);
        this.db.prepare('DELETE FROM replay_days WHERE day < ?').run(today - RETENTION_OFFSET);
      }
      const result = fn(m);
      if (JSON.stringify(m) !== before) {
        this.db.prepare('UPDATE replay_manifest SET body=? WHERE generation=?').run(this.seal(m), this.local.generation);
      }
      this.check();
      return result;
    }).immediate();
  }

  private load(e: Entry): ActivitySnapshot {
    const device = this.devices.find(d => d.deviceId === e.deviceId)!;
    const row = this.db.prepare('SELECT body FROM replay_days WHERE device=? AND day=?')
      .get(e.deviceId, e.day) as { body: Buffer } | undefined;
    if (!row) throw new Error('Missing replay row');
    const s = snapshotFor(device, this.cipher.open(this.local.key, row.body,
      'day', device, this.local, [e.day, e.revision]));
    if (s.revision !== e.revision || s.window.startMs !== e.day) throw new Error('Corrupt replay row');
    return s;
  }

  private replace(m: Manifest, device: ReplayDevice, s: ActivitySnapshot): boolean {
    const day = s.window.startMs;
    if (day > m.today) throw new Error('Future replay day');
    if (day < m.today - RETENTION_OFFSET) return false;
    const previous = m.entries.find(e => e.deviceId === device.deviceId && e.day === day);
    if (previous) {
      applyActivitySnapshot(this.load(previous), s); // validates same-revision content
      if (s.revision < previous.revision) return false;
      if (s.revision === previous.revision) return true;
    }
    if (device === this.local && s.revision !== (previous?.revision ?? 0) + 1) {
      throw new Error('Skipped local revision');
    }
    const body = this.cipher.seal(this.local.key, s, 'day', device, this.local, [day, s.revision]);
    this.db.prepare('INSERT OR REPLACE INTO replay_days VALUES (?, ?, ?)').run(device.deviceId, day, body);
    if (previous) m.entries.splice(m.entries.indexOf(previous), 1);
    m.entries.push({ deviceId: device.deviceId, day, revision: s.revision, acknowledged: [] });
    return true;
  }

  checkpoint(): number { return this.transaction(m => m.checkpoint); }

  /** A producer may acknowledge its native batch only after this returns.
   * Lost producer acknowledgements retry the same canonical batch. */
  commit(checkpoint: number, days: unknown[]): boolean {
    this.check();
    if (!Number.isSafeInteger(checkpoint) || checkpoint < 1 || !Array.isArray(days) || !days.length || days.length > 7) {
      throw new Error('Invalid correction batch');
    }
    const snapshots = days.map(v => snapshotFor(this.local, v)).sort((a, b) => a.window.startMs - b.window.startMs);
    if (new Set(snapshots.map(s => s.window.startMs)).size !== snapshots.length) throw new Error('Duplicate day');
    const batch = digest(encode(snapshots));
    return this.transaction(m => {
      const retry = checkpoint === m.checkpoint && m.batch === batch;
      if (!retry && checkpoint !== m.checkpoint + 1) throw new Error('Checkpoint conflict');
      // Re-read and authenticate the retained rows even for an exact retry.
      for (const s of snapshots) {
        if (s.window.startMs < m.today - RETENTION_OFFSET) continue; // consume expired offline work without resurrecting it
        if (!this.replace(m, this.local, s)) throw new Error('Stale local correction');
      }
      m.checkpoint = checkpoint;
      m.batch = batch;
      return !retry;
    });
  }

  calculate(day: number, maxGapMs: number): MeasuredTimeline {
    const window = windowFor(day);
    return this.transaction(m => measureActivityTimeline(window, this.registry(),
      m.entries.filter(e => e.day === day).map(e => this.load(e)), maxGapMs));
  }

  /** Read every intersecting revision inside one account transaction. */
  calculateLocalDay(date: string, timeZone: string, maxGapMs: number) {
    this.check();
    const window = localDayWindow(date, timeZone);
    const rows = this.transaction(m => m.entries
      .filter(e => e.day < window.endMs && e.day + DAY > window.startMs)
      .map(e => this.load(e)));
    return measureLocalDay(date, timeZone, this.registry(), rows, maxGapMs);
  }

  pending(peerId: string) {
    this.peer(peerId);
    return this.transaction(m => m.entries.filter(e =>
      e.deviceId === this.local.deviceId && !e.acknowledged.includes(peerId))
      .map(({ day, revision }) => ({ day, revision })).sort((a, b) => a.day - b.day));
  }

  /** Authenticate the sender and commit before emitting a delivery receipt.
   * A superseded or expired packet cannot undo a replacement. */
  receive(peerId: string, packet: Uint8Array): Buffer | null {
    this.check();
    const peer = this.peer(peerId);
    const s = snapshotFor(peer, this.cipher.open(peer.key, packet, 'snapshot', peer, this.local));
    if (!this.transaction(m => this.replace(m, peer, s))) return null;
    return this.cipher.seal(peer.key, digest(packet), 'receipt', this.local, peer);
  }

  /** Bounded drain over the current seven days. The caller schedules retries.
   * A transport exception leaves the current and remaining revisions pending. */
  async flush(peerId: string, send: (bytes: Uint8Array) => Promise<Uint8Array | null>): Promise<number> {
    this.check();
    const active = this.inflight.get(peerId);
    if (active) return active;
    const task = Promise.resolve().then(() => this.drain(peerId, send))
      .finally(() => this.inflight.delete(peerId));
    this.inflight.set(peerId, task);
    return task;
  }

  private async drain(peerId: string, send: (bytes: Uint8Array) => Promise<Uint8Array | null>): Promise<number> {
    const peer = this.peer(peerId);
    let count = 0;
    for (const { day, revision } of this.pending(peerId)) {
      const packet = this.transaction(m => {
        const e = m.entries.find(x => x.deviceId === this.local.deviceId && x.day === day && x.revision === revision);
        return e && !e.acknowledged.includes(peerId)
          ? this.cipher.seal(peer.key, this.load(e), 'snapshot', this.local, peer) : null;
      });
      if (!packet) continue;
      const expected = digest(packet);
      const reply = await send(packet);
      this.check();
      if (reply === null) continue;
      if (this.cipher.open(peer.key, reply, 'receipt', peer, this.local) !== expected) {
        throw new Error('Mismatched replay receipt');
      }
      count += this.transaction(m => {
        const e = m.entries.find(x => x.deviceId === this.local.deviceId && x.day === day && x.revision === revision);
        if (!e || e.acknowledged.includes(peerId)) return 0;
        e.acknowledged.push(peerId);
        return 1;
      });
    }
    return count;
  }

  /** Retain only the retired generation fence. A new enrollment needs fresh keys. */
  erase(): void {
    this.check();
    ActivityReplay.retire(this.db, this.owner, this.local.generation);
  }

  static retire(db: Database.Database, owner: TimelineOwner, generation: string): void {
    owner.requireCurrent();
    db.transaction(() => {
      // A pending vault entry can precede even the first schema transaction.
      db.exec(MANIFEST_SCHEMA);
      db.prepare('INSERT OR IGNORE INTO replay_manifest(generation) VALUES (?)').run(generation);
      const changed = db.prepare('UPDATE replay_manifest SET body=NULL WHERE generation=? AND body IS NOT NULL')
        .run(generation).changes;
      if (changed) db.exec('DELETE FROM replay_days');
      owner.requireCurrent();
    }).immediate();
  }
}
