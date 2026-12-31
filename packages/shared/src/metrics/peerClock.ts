import type { ClockPolicy } from './activityTimeline';
import { ClockEraTracker, type VerifiedTimeAnchor, type AlignedInterval } from './clockProvenance';

// A relative time domain only. This module cannot issue a UTC anchor.
export interface PeerClockPolicy {
  maxRoundTripMs: number;
  maxAgeMs: number;
  /** Bound on the rate of local ticks per peer tick, including BOTH clocks. */
  maxRelativeDriftPpm: number;
  /** Combined local + peer timestamp error in local ms, including rounding. */
  timestampErrorMs: number;
  maxUncertaintyMs: number;
  maxWallJumpMs: number;
}

export interface PeerLocalSample {
  monoMs: number;
  wallMs: number;
  accountScope: string;
  sessionToken: string;
}

export interface PeerClockRequest {
  version: 1;
  sessionId: string;
  fromClockId: string;
  toClockId: string;
  sequence: number;
}

export interface PeerClockReply extends PeerClockRequest {
  receivedMonoMs: number;
  sentMonoMs: number;
}

export interface RelativeInterval {
  clockId: string;
  startMonoMs: number;
  endMonoMs: number;
  /** Clock conversion only. Capture and sampling errors remain additional. */
  uncertaintyMs: number;
}

interface Exchange { t1: number; t2: number; t3: number; t4: number }

const MAX_AGE = 26 * 3600000;
const MAX_TICK = 2 ** 48 - 1; // Leave exact integer headroom for signed offsets.
const MAX_SAMPLES = 8;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST_KEYS = ['version', 'sessionId', 'fromClockId', 'toClockId', 'sequence'];
const REPLY_KEYS = [...REQUEST_KEYS, 'receivedMonoMs', 'sentMonoMs'];

function integer(x: unknown, min = 0, max = MAX_TICK): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max;
}

function validPolicy(p: PeerClockPolicy): boolean {
  return !!p && integer(p.maxRoundTripMs, 1, 60000) && integer(p.maxAgeMs, p.maxRoundTripMs, MAX_AGE)
    && integer(p.maxRelativeDriftPpm, 0, 100000) && integer(p.timestampErrorMs, 2, 60000)
    && integer(p.maxUncertaintyMs, 0, MAX_AGE) && integer(p.maxWallJumpMs, 0, MAX_AGE);
}

/**
 * One instance per authenticated connection and ordered pair of clock eras.
 * The transport must mint a fresh opaque sessionId, authenticate frames before
 * dispatch and return null from readLocal when that binding is no longer live.
 * Identity strings on the wire provide correlation only. Never persist sessions.
 */
export class PeerClockSession {
  private readonly localId: string;
  private readonly policy: Readonly<PeerClockPolicy>;
  private closed = false;
  private sequence = 0;
  private lastRequest = 0;
  // Expiry discards calibration bounds, never the era's rollback guard.
  private lastPeerSend = 0;
  private pending: number | null = null;
  private samples: Exchange[] = [];

  constructor(
    private readonly era: ClockEraTracker,
    private readonly sessionId: string,
    private readonly peerId: string,
    private readonly peerDeviceId: string,
    policy: PeerClockPolicy,
    private readonly readLocal: () => PeerLocalSample | null,
  ) {
    const localId = era.currentClockId;
    if (!localId || localId === peerId || typeof sessionId !== 'string' || !ID.test(sessionId)
        || typeof peerDeviceId !== 'string' || !ID.test(peerDeviceId)
        || typeof peerId !== 'string' || !ID.test(peerId) || !validPolicy(policy)) {
      throw new Error('Invalid peer clock binding or policy');
    }
    this.localId = localId;
    this.policy = Object.freeze({ ...policy });
  }

  close(): void {
    this.closed = true;
    this.pending = null;
    this.samples = [];
  }

  private tick(): number | null {
    if (this.closed) return null;
    const s = this.readLocal();
    if (!s || this.era.currentClockId !== this.localId || !integer(s.monoMs)
        || !this.era.observeSample(s.monoMs, s.wallMs, this.policy.maxWallJumpMs,
          s.accountScope, s.sessionToken).ok) {
      this.close();
      return null;
    }
    this.samples = this.samples.filter(x => s.monoMs - x.t1 <= this.policy.maxAgeMs);
    return s.monoMs;
  }

  private header(sequence: number): PeerClockRequest {
    return { version: 1, sessionId: this.sessionId, fromClockId: this.localId,
      toClockId: this.peerId, sequence };
  }

  private matches(value: unknown, keys: string[]): value is Record<string, unknown> & PeerClockRequest {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const x = value as Record<string, unknown>;
    return Object.keys(x).length === keys.length
      && keys.every(k => Object.prototype.hasOwnProperty.call(x, k))
      && x.version === 1 && x.sessionId === this.sessionId && x.fromClockId === this.peerId
      && x.toClockId === this.localId && integer(x.sequence, 1);
  }

  /** A retry supersedes any outstanding request, even after an offline gap. */
  request(): PeerClockRequest | null {
    const now = this.tick();
    if (now === null || this.sequence >= MAX_TICK) return null;
    this.pending = now;
    return this.header(++this.sequence);
  }

  respond(request: unknown): PeerClockReply | null {
    const received = this.tick();
    if (received === null || !this.matches(request, REQUEST_KEYS)
        || request.sequence <= this.lastRequest) return null;
    this.lastRequest = request.sequence;
    const sent = this.tick();
    if (sent === null) return null;
    return { ...this.header(request.sequence), receivedMonoMs: received, sentMonoMs: sent };
  }

  accept(reply: unknown): boolean {
    const t4 = this.tick();
    const t1 = this.pending;
    if (t4 === null || t1 === null || !this.matches(reply, REPLY_KEYS)
        || reply.sequence !== this.sequence) return false;
    this.pending = null;
    const { receivedMonoMs: t2, sentMonoMs: t3 } = reply;
    if (!integer(t2) || !integer(t3)) return false;
    if (t2 < this.lastPeerSend || t3 < t2 || t3 - t2 > 2 * MAX_AGE) {
      this.close();
      return false;
    }
    this.lastPeerSend = t3;
    if (t4 - t1 > this.policy.maxRoundTripMs) return false;
    this.samples.push({ t1, t2, t3, t4 });
    // Check agreement before eviction. Disjoint bounds invalidate this pairing.
    if (!this.offsetBounds(t3)) {
      this.close();
      return false;
    }
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    return true;
  }

  // The peer received after t1 and sent before t4. Neither direction needs
  // a symmetric delay. Expand each inequality to cover drift through the end
  // of the requested span, then intersect all still-valid offset ranges.
  private offsetBounds(end: number): [number, number] | null {
    const { timestampErrorMs: error, maxRelativeDriftPpm: ppm } = this.policy;
    const drift = (elapsed: number) => Math.ceil(elapsed * ppm / 1000000);
    let lower = -Infinity;
    let upper = Infinity;
    for (const { t1, t2, t3, t4 } of this.samples) {
      if (end < t3 || end - t2 > 2 * MAX_AGE) return null;
      lower = Math.max(lower, t1 - t2 - error - drift(end - t2));
      upper = Math.min(upper, t4 - t3 + error + drift(end - t3));
    }
    return lower <= upper ? [lower, upper] : null;
  }

  /** A peer offset can only supplement the local era's independently verified
   * UTC anchor. Check the entire error envelope against its validity window. */
  align(
    deviceId: string, peerClockId: string, start: number, end: number,
    anchor: VerifiedTimeAnchor, policy: ClockPolicy, captureMs: number, samplingMs: number,
    roundingMs: number,
  ): AlignedInterval | null {
    if (deviceId !== this.peerDeviceId || !integer(roundingMs, 0, MAX_AGE)) return null;
    const span = this.project(peerClockId, start, end);
    if (!span || anchor !== this.era.currentAnchor) return null;
    const u = span.uncertaintyMs;
    const local = this.era.alignInterval(span.startMonoMs - u, span.endMonoMs + u, policy, captureMs, samplingMs);
    if (!local) return null;
    const peerClockMs = u + Math.ceil(
      (captureMs + samplingMs + roundingMs) * this.policy.maxRelativeDriftPpm / 1000000,
    );
    const totalMs = local.uncertaintyMs + peerClockMs;
    if (totalMs + roundingMs > MAX_AGE) return null;
    return {
      startEpochMs: local.startEpochMs + u,
      endEpochMs: local.endEpochMs - u,
      uncertaintyMs: totalMs,
      components: { ...local.components, peerClockMs, totalMs },
    };
  }

  project(peerClockId: string, start: number, end: number): RelativeInterval | null {
    const now = this.tick();
    const latest = this.samples[this.samples.length - 1];
    if (now === null || !latest || peerClockId !== this.peerId
        || !integer(start, latest.t3) || !integer(end, start + 1)) return null;
    const bounds = this.offsetBounds(end);
    if (!bounds) return null;
    const [lower, upper] = bounds;
    const center = lower + Math.floor((upper - lower) / 2);
    const uncertaintyMs = upper - center;
    if (uncertaintyMs > this.policy.maxUncertaintyMs || start + lower < 0 || end + upper > now) return null;
    return { clockId: this.localId, startMonoMs: start + center, endMonoMs: end + center, uncertaintyMs };
  }
}
