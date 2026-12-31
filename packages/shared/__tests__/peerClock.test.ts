import { readFileSync } from 'fs';
import { join } from 'path';
import { aggregateActivityTimeline, qualifyConfirmedRun, ClockEraTracker, PeerClockSession, qualifyObservations } from '../src';

const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/peer-clock-v1.json'), 'utf8'));

function endpoint(local = 'desk', remote = 'phone', policy = {}) {
  const era = new ClockEraTracker();
  const clock = { monoMs: 0, wallOffset: 50000, accountScope: 'owner', sessionToken: 'login', trusted: true };
  era.beginEra(local, 0, clock.wallOffset, clock.accountScope, clock.sessionToken);
  const session = new PeerClockSession(era, 'pair-1', remote, 'device-B', { ...fixture.policy, ...policy }, () =>
    clock.trusted ? { monoMs: clock.monoMs, wallMs: clock.wallOffset + clock.monoMs,
      accountScope: clock.accountScope, sessionToken: clock.sessionToken } : null,
  );
  function exchange([t1, t2, t3, t4]: number[]) {
    clock.monoMs = t1;
    const request = session.request()!;
    clock.monoMs = t4;
    return session.accept({ ...fixture.reply, sequence: request.sequence,
      receivedMonoMs: t2, sentMonoMs: t3 });
  }
  return { clock, era, session, exchange };
}

describe('relative peer clock', () => {
  for (const c of fixture.cases) {
    test(c.name, () => {
      const { session, clock, exchange } = endpoint('desk', 'phone', c.policy);
      expect(exchange(c.times)).toBe(!c.reject);
      if (c.next) expect(exchange(c.next)).toBe(true);
      clock.monoMs = c.now;
      const span = session.project('phone', c.span[0], c.span[1]);
      expect(span && [span.startMonoMs, span.endMonoMs, span.uncertaintyMs]).toEqual(c.expected);
    });
  }
});

test('two endpoints exchange only clock data and consume each sequence once', () => {
  const a = endpoint();
  const b = endpoint('phone', 'desk');
  a.clock.monoMs = 1000;
  b.clock.monoMs = 5010;
  const request = a.session.request();
  expect(request).toEqual(fixture.request);
  expect(b.session.respond({ ...request, url: 'private' })).toBeNull();
  const reply = b.session.respond(JSON.parse(JSON.stringify(request)));
  expect(reply).toEqual({ ...fixture.reply, sentMonoMs: 5010 });
  expect(b.session.respond(request)).toBeNull();
  a.clock.monoMs = 1020;
  expect(a.session.accept(JSON.parse(JSON.stringify(reply)))).toBe(true);
  expect(a.session.accept(reply)).toBe(false);
  expect(a.era.currentAnchor).toBeNull();
});

test('wrong session, self-certification, clock mismatch and superseded responses cannot calibrate', () => {
  const { session, clock } = endpoint();
  clock.monoMs = 1000;
  session.request();
  session.request();
  clock.monoMs = 1024;
  const reply = { ...fixture.reply, sequence: 2 };
  for (const bad of [null, [], fixture.reply, { ...reply, sessionId: 'stale' },
    { ...reply, fromClockId: 'other' }, { ...reply, toClockId: 'other' },
    { ...reply, authenticated: true }, { ...reply, packageName: 'private' }]) {
    expect(session.accept(bad)).toBe(false);
  }
  expect(session.project('phone', 5100, 5200)).toBeNull();
  expect(session.accept(reply)).toBe(true);
  clock.monoMs = 1300;
  expect(session.project('wrong', 5100, 5200)).toBeNull();
  expect(session.project('phone', 5100, 5200)).not.toBeNull();
});

test.each(['owner', 'login', 'rollback', 'wall', 'revoked', 'restart', 'suspend'])(
  '%s invalidates the session, including previously accepted samples', reason => {
    const { session, clock, era, exchange } = endpoint();
    expect(exchange(fixture.cases[0].times)).toBe(true);
    clock.monoMs = 1300;
    if (reason === 'owner') clock.accountScope = 'next';
    if (reason === 'login') clock.sessionToken = 'next';
    if (reason === 'rollback') clock.monoMs = 200;
    if (reason === 'wall') clock.wallOffset += 51;
    if (reason === 'revoked') clock.trusted = false;
    if (reason === 'restart') era.beginEra('next', 0, 0, 'owner', 'login');
    if (reason === 'suspend') era.invalidate('suspend-resume');
    expect(session.project('phone', 5100, 5200)).toBeNull();
    clock.trusted = true;
    expect(session.request()).toBeNull();
  },
);

test('incompatible samples clear the prior calibration', () => {
  const { exchange, session } = endpoint();
  expect(exchange(fixture.cases[0].times)).toBe(true);
  expect(exchange([1100, 7100, 7104, 1124])).toBe(false);
  expect(session.request()).toBeNull();
});

test('offline expiry drops old bounds and a new exchange recovers', () => {
  const { exchange, session, clock } = endpoint();
  expect(exchange(fixture.cases[0].times)).toBe(true);
  clock.monoMs = 12000;
  expect(session.project('phone', 5100, 5200)).toBeNull();
  expect(exchange([12000, 16010, 16014, 12024])).toBe(true);
  clock.monoMs = 13000;
  expect(session.project('phone', 16100, 16200)?.startMonoMs).toBe(12100);
});

test('unsafe timestamps and invalid policy fail closed', () => {
  for (const t of [NaN, Infinity, -1, 0.1, 2 ** 48, '5010']) {
    expect(endpoint().exchange([1000, t as number, 5014, 1024])).toBe(false);
  }
  for (const p of [{ maxAgeMs: 10 }, { timestampErrorMs: 0 }, { maxRelativeDriftPpm: -1 }]) {
    expect(() => endpoint('desk', 'phone', p)).toThrow();
  }
});

test('qualifier requires a matching installed UTC anchor, direct evidence and bound installation', () => {
  const { exchange, session, clock, era } = endpoint();
  const { anchor, device, observation, policy, window, expectedSpan, expectedUncertaintyMs } = fixture.integration;
  expect(exchange(fixture.cases[0].times)).toBe(true);
  clock.monoMs = 1300;
  const run = (changes = {}, identity = device) => qualifyObservations({
    device: identity, policy, window, peerClock: session, anchor: era.currentAnchor,
    revision: 1, observations: [{ ...observation, ...changes }],
  });
  expect(run().status).toBe('unaligned');
  expect(era.installAnchor(anchor, policy).accepted).toBe(true);
  const result = run();
  expect(result.snapshot?.spans).toEqual([expectedSpan]);
  expect(result.snapshot?.clockUncertaintyMs).toBe(expectedUncertaintyMs);
  expect(result.diagnostics.worstCaseUncertainty?.peerClockMs).toBe(12);
  for (const change of [{ source: 'ios' }, { evidenceQuality: 'wall-only' },
    { evidenceQuality: 'monotonic-mapped' }, { kind: 'device-state-interactive' },
    { reason: 'permission-lost' }, { clockId: 'desk' }]) {
    expect(run(change).snapshot).toBeNull();
  }
  expect(run({}, { ...device, deviceId: 'other' }).snapshot).toBeNull();
  expect(era.installAnchor({ ...anchor, sentMonoMs: 1080, receivedMonoMs: 1090 }, policy).accepted).toBe(true);
  expect(run().snapshot).toBeNull(); // nominal 1100 is valid, earliest 1088 is too early
});

test('expiry cannot hide a peer rollback within the same era', () => {
  const { exchange, session } = endpoint();
  expect(exchange(fixture.cases[0].times)).toBe(true);
  expect(exchange([12000, 50, 54, 12024])).toBe(false);
  expect(session.request()).toBeNull();
});

// An independent affine clock model. Schedule the two network legs separately
// and round the observed ticks down, retaining the exact times for comparison.
test('projected bounds contain both endpoints across skew, asymmetry and sample eviction', () => {
  let seed = 20261231;
  const draw = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  const high = 2 ** 48 - 1000000000;
  let exchanges = 0;
  for (let i = 0; i < 10000; i++) {
    const localStart = i % 3 === 0 ? high : 100000;
    const peerStart = i % 4 === 0 ? high : 1000000 + draw(900000);
    const ppm = draw(200001) - 100000;
    const rate = 1 + ppm / 1000000;
    const toLocal = (p: number) => localStart + (p - peerStart) * rate;
    const toPeer = (t: number) => peerStart + (t - localStart) / rate;
    let now = localStart;
    const era = new ClockEraTracker();
    era.beginEra('desk', localStart, 10000, 'owner', 'login');
    const session = new PeerClockSession(era, 'pair-1', 'phone', 'device-B', {
      ...fixture.policy, maxRelativeDriftPpm: Math.abs(ppm), maxAgeMs: 100000,
      maxUncertaintyMs: 100000, maxRoundTripMs: 500,
    }, () => ({
      monoMs: Math.floor(now), wallMs: 10000 + Math.floor(now) - localStart,
      accountScope: 'owner', sessionToken: 'login',
    }));
    const count = 1 + draw(14);
    for (let n = 0; n < count; n++) {
      const request = session.request()!;
      now += draw(160);
      const receivedMonoMs = Math.floor(toPeer(now));
      now += draw(35);
      const sentMonoMs = Math.floor(toPeer(now));
      now += draw(160);
      if (!session.accept({ ...fixture.reply, sequence: request.sequence, receivedMonoMs, sentMonoMs })) {
        throw new Error('Rejected a valid exchange in session ' + i);
      }
      now += draw(130);
      exchanges++;
    }
    const start = Math.ceil(toPeer(now)) + draw(100);
    const end = start + draw(25000) + 1;
    now = toLocal(end) + 15000;
    const span = session.project('phone', start, end);
    if (!span || Math.abs(toLocal(start) - span.startMonoMs) > span.uncertaintyMs ||
        Math.abs(toLocal(end) - span.endMonoMs) > span.uncertaintyMs) {
      throw new Error('Invalid clock projection in session ' + i);
    }
  }
  expect(exchanges).toBe(75128);
});

test('only a complete confirmed run can supply coherent handoff boundaries', () => {
  const { exchange, session, clock, era } = endpoint();
  const { device, window, policy, anchor } = fixture.integration;
  const data = JSON.parse(readFileSync(join(__dirname, 'fixtures/live-transitions-v1.json'), 'utf8'));
  const { desktop, phone, badEdges } = data.confirmed;
  const desk = { deviceId: 'device-A', deviceType: 'desktop' as const };
  expect(exchange(fixture.cases[0].times)).toBe(true);
  clock.monoMs = 2200;
  const common = { era, policy, revision: 1, endpointErrorMs: 1, window };
  const remote = (edges: unknown, changes = {}) => qualifyConfirmedRun({
    ...common, device, clockId: 'phone', source: 'android', peerClock: session, read: () => edges, ...changes,
  });
  const local = () => qualifyConfirmedRun({
    ...common, device: desk, clockId: 'desk', source: 'macos', read: () => desktop,
  });
  expect(remote(phone)).toBeNull();
  expect(era.installAnchor(anchor, policy).accepted).toBe(true);
  expect(local()).toBeNull(); // beyond last local sample
  const b = remote(phone)!;
  const a = local()!;
  expect([a.clockUncertaintyMs, b.clockUncertaintyMs]).toEqual([14, 26]);
  const aggregate = (other = b, gap = 200) =>
    aggregateActivityTimeline(window, [desk, device], [a, other, other], gap).observed!;
  expect(aggregate().phoneDesktopHandoffCandidates).toBe(1);
  expect(aggregate(b, 139).handoffCandidates).toBe(0);
  expect(aggregate({ ...b, version: 2 }).handoffCandidates).toBe(0);
  // The actual gap is bounded by the nominal gap ± (14 + 26) ms.
  // Include only gaps whose entire range fits the 0..200 ms policy.
  for (let gap = -110; gap <= 250; gap++) {
    const edges = [phone[0], { ...phone[1], monoMs: 5500 + gap }, phone[2]];
    const result = aggregate(remote(edges)!);
    const expected = gap >= 40 && gap <= 160 ? 1 : 0;
    expect(result.handoffCandidates).toBe(expected);
    expect(result.phoneDesktopHandoffCandidates).toBe(expected);
    expect(result.phoneDesktopOverlapMs).toEqual({ lower: Math.max(0, -gap - 40), upper: Math.max(0, 40 - gap) });
  }
  const third = { deviceId: 'third', deviceType: 'desktop' };
  const devices = [desk, device, third];
  expect(aggregateActivityTimeline(window, devices, [a, b], 200).observed).toBeNull();
  const busy = { ...a, ...third, spans: [{ ...a.spans[0], endMs: a.spans[1]!.endMs }] };
  expect(aggregateActivityTimeline(window, devices, [a, b, busy], 200).observed?.handoffCandidates).toBe(0);
  for (const patch of badEdges) expect(remote([phone[0], { ...phone[1], ...patch }, phone[2]])).toBeNull();
  for (const value of [data.android, data.android.events, b, null, phone.slice(0, 2), phone.slice(1)]) {
    expect(remote(value)).toBeNull();
  }
  for (const changes of [{ clockId: 'other' }, { device: { ...device, deviceId: 'other' } },
    { source: 'ios' }, { endpointErrorMs: 0 }, { peerClock: undefined }]) expect(remote(phone, changes)).toBeNull();
  era.invalidate('account-changed');
  expect(remote(phone)).toBeNull();
  expect(local()).toBeNull();
});
