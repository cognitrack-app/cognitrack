import { readFileSync } from 'fs';
import { join } from 'path';
import {
  aggregateActivityTimeline,
  alignMonotonicInterval,
  applyActivitySnapshot,
  ClockEraTracker,
  evaluateCalibrationStatus,
  partitionSpanByUtcDay,
  qualifyObservations,
  verifyTimeAuthorityEvidence,
} from '../src';

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/clock-provenance-v1.json'), 'utf8'),
);

function mustAnchor() {
  const result = verifyTimeAuthorityEvidence(fixture.anchor, 'boot-A', fixture.policy);
  if (!result.accepted) throw new Error('Expected fixture anchor to be accepted: ' + result.reason);
  return result.verified;
}

describe('clock provenance foundation (Phase 5B.2A)', () => {
  for (const c of fixture.anchorCases) {
    test('anchor: ' + c.name, () => {
      const actual = verifyTimeAuthorityEvidence(c.evidence, c.activeClockId, fixture.policy);
      if (c.expected.accepted) {
        expect(actual.accepted).toBe(true);
        if (actual.accepted) {
          expect({
            accepted: true,
            authorityId: actual.verified.authorityId,
            protocol: actual.verified.protocol,
            extraRoundingMs: actual.verified.extraRoundingMs,
            expiresAtMonoMs: actual.verified.expiresAtMonoMs,
          }).toEqual(c.expected);
        }
      } else {
        expect(actual).toEqual(c.expected);
      }
    });
  }

  for (const c of fixture.calibrationCases) {
    test('calibration: ' + c.name, () => {
      const anchor = mustAnchor();
      expect(evaluateCalibrationStatus(anchor, c.activeClockId, c.atMonoMs, fixture.policy)).toEqual(
        c.expected,
      );
    });
  }

  for (const c of fixture.partitionCases) {
    test('utc partition: ' + c.name, () => {
      expect(partitionSpanByUtcDay(c.startMs, c.endMs, c.state, c.clockUncertaintyMs)).toEqual(
        c.expected,
      );
    });
  }

  test('ClockEraTracker accepts a phone 8 seconds ahead of UTC and rejects jumps, resets, and account changes', () => {
    const tracker = new ClockEraTracker();
    // Local wall clock is 8 seconds ahead of true UTC (1735000008000 vs 1735000000000).
    tracker.beginEra('boot-A', 1000, 1735000008000, 'acct-hash-1', 'sess-1');
    const anchorRes = tracker.installAnchor(fixture.anchor, fixture.policy);
    expect(anchorRes.accepted).toBe(true);
    expect(tracker.observeSample(2100, 1735000009100, 1000, 'acct-hash-1', 'sess-1')).toEqual({
      ok: true,
      clockId: 'boot-A',
    });

    const aligned = tracker.alignInterval(2100, 7100, fixture.policy, 10, 2000);
    expect(aligned).not.toBeNull();
    // Aligned to true UTC (~1735000001050), NOT the skewed +8s local wall clock.
    expect(aligned!.startEpochMs).toBe(1735000001050);
    expect(aligned!.endEpochMs).toBe(1735000006050);

    // Wall-clock jump invalidates era and clears anchor.
    expect(tracker.observeSample(3100, 1735000025000, 1000, 'acct-hash-1', 'sess-1')).toEqual({
      ok: false,
      reason: 'clock-discontinuity',
    });
    expect(tracker.active).toBe(false);
    expect(tracker.alignInterval(3100, 4100, fixture.policy, 0, 0)).toBeNull();

    // Account change invalidates era immediately.
    tracker.beginEra('boot-B', 5000, 1735000030000, 'acct-hash-1', 'sess-2');
    expect(tracker.observeSample(6000, 1735000031000, 1000, 'acct-hash-2', 'sess-2')).toEqual({
      ok: false,
      reason: 'account-changed',
    });
    expect(tracker.active).toBe(false);

    // Explicit calibration invalidation clears era and anchor.
    tracker.beginEra('boot-C', 7000, 1735000032000, 'acct-hash-2', 'sess-3');
    expect(
      tracker.installAnchor({ ...fixture.anchor, clockId: 'boot-C', sentMonoMs: 7000, receivedMonoMs: 7050 }, fixture.policy).accepted,
    ).toBe(true);
    tracker.invalidateCalibration();
    expect(tracker.snapshot().active).toBe(false);
    expect(tracker.snapshot().invalidationReason).toBe('calibration-invalid');
    expect(tracker.snapshot().hasVerifiedAnchor).toBe(false);
  });

  test('ClockEraTracker rejects pre-era anchor and backward monotonic tick', () => {
    const tracker = new ClockEraTracker();
    tracker.beginEra('boot-A', 2000, 1735000000000, 'acct-1', 'sess-1');
    expect(tracker.installAnchor(fixture.anchor, fixture.policy)).toEqual({
      accepted: false,
      reason: 'anchor-predates-era',
    });
    expect(tracker.observeSample(1999, 1735000000000, 1000, 'acct-1', 'sess-1')).toEqual({
      ok: false,
      reason: 'clock-discontinuity',
    });
  });
});

describe('observation qualification and normalization (Phase 5B.2E)', () => {
  for (const c of fixture.qualificationCases) {
    test('qualify: ' + c.name, () => {
      const result = qualifyObservations({
        device: c.device,
        window: c.window,
        revision: c.revision,
        observations: c.observations,
        anchor: c.useAnchor ? mustAnchor() : null,
        policy: fixture.policy,
      });
      expect(result).toEqual(c.expected);
    });
  }

  for (const c of fixture.invalidQualificationCases) {
    test('rejects invalid observation: ' + c.name, () => {
      expect(() =>
        qualifyObservations({
          device: c.device,
          window: c.window,
          revision: c.revision,
          observations: c.observations,
          anchor: mustAnchor(),
          policy: fixture.policy,
        }),
      ).toThrow();
    });
  }

  test('qualified desktop + skewed-clock phone feed directly into Phase 5A aggregateActivityTimeline', () => {
    const window = { startMs: 1734998400000, endMs: 1735084800000 };
    const anchor = mustAnchor();
    const desktop = qualifyObservations({
      device: { deviceId: 'desktop-A', deviceType: 'desktop' },
      window,
      revision: 1,
      anchor,
      policy: fixture.policy,
      observations: [
        {
          source: 'macos',
          kind: 'foreground-active',
          evidenceQuality: 'monotonic-bracketed',
          clockId: 'boot-A',
          monoStartMs: 2000,
          monoEndMs: 32000,
          captureLatencyMs: 10,
          samplingUncertaintyMs: 100,
          extraRoundingMs: 0,
          reason: null,
        },
      ],
    });
    const phone = qualifyObservations({
      device: { deviceId: 'phone-A', deviceType: 'phone' },
      window,
      revision: 1,
      anchor,
      policy: fixture.policy,
      observations: [
        {
          source: 'android',
          kind: 'foreground-active',
          evidenceQuality: 'monotonic-bracketed',
          clockId: 'boot-A',
          monoStartMs: 12000,
          monoEndMs: 42000,
          captureLatencyMs: 10,
          samplingUncertaintyMs: 100,
          extraRoundingMs: 0,
          reason: null,
        },
      ],
    });
    expect(desktop.status).toBe('qualified');
    expect(phone.status).toBe('qualified');
    const joint = aggregateActivityTimeline(
      window,
      [
        { deviceId: 'desktop-A', deviceType: 'desktop' },
        { deviceId: 'phone-A', deviceType: 'phone' },
      ],
      [desktop.snapshot!, phone.snapshot!],
      10_000,
    );
    expect(joint.observed).not.toBeNull();
    // Both overlap by ~20,000 ms (minus/plus conservative uncertainty < 250 ms each).
    expect(joint.observed!.phoneDesktopOverlapMs!.lower).toBeGreaterThan(19_000);
    expect(joint.observed!.phoneDesktopOverlapMs!.upper).toBeLessThan(21_000);
  });
});


describe('independent provenance regressions', () => {
  const policy = { maxRoundTripMs: 200, maxAgeMs: 1000, maxDriftPpm: 0 };
  const evidence = { authorityId: 'audit', protocol: 'nts', authenticated: true,
    accuracyBoundVerified: true, clockId: 'era-A', sentMonoMs: 0, receivedMonoMs: 0,
    serverEpochMs: 100000, serverErrorMs: 0, resolutionMs: 1 };
  const verified = (p = policy) => {
    const r = verifyTimeAuthorityEvidence(evidence, 'era-A', p);
    if (!r.accepted) throw Error(r.reason);
    return r.verified;
  };
  const device = { deviceId: 'desk-A', deviceType: 'desktop' as const };
  const mk = (s: number, e: number, extra = {}) => ({ source: 'macos', kind: 'foreground-active',
    evidenceQuality: 'monotonic-bracketed', clockId: 'era-A', monoStartMs: s, monoEndMs: e,
    captureLatencyMs: 0, samplingUncertaintyMs: 9, extraRoundingMs: 0, reason: null, ...extra });
  const qualify = (observations: unknown, window = {startMs: 100000, endMs: 100500}) =>
    qualifyObservations({device, window, revision: 1, observations, anchor: verified(), policy});
  const bounds = (q: ReturnType<typeof qualify>) => aggregateActivityTimeline(
    q.snapshot!.window, [device], [q.snapshot!], 100).observed!.uniqueActiveTimeMs;

  test('independent adjacent observations are eroded before union', () => {
    const q = qualify([mk(100, 200), mk(200, 300)]);
    expect(bounds(q)).toEqual({lower: 160, upper: 220});
    expect(applyActivitySnapshot(null, q.snapshot)).toEqual(q.snapshot);
  });
  test('boundary-only evidence reaches both neighboring reporting windows', () => {
    const q = qualify([mk(80, 100), mk(200, 240)], {startMs: 100100, endMs: 100500});
    expect(bounds(q)).toEqual({lower: 20, upper: 70});
    expect(q.diagnostics.boundaryClipped).toBe(true);
    expect(bounds(qualify([mk(100, 120)], {startMs: 100000, endMs: 100100}))).toEqual({lower: 0, upper: 10});
    expect(bounds(qualify([mk(80, 100)], {startMs: 100100, endMs: 100500}))).toEqual({lower: 0, upper: 10});
  });
  test('independent endpoint shifts cannot violate union or overlap bounds', () => {
    let seed = 12;
    const random = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    const window = {startMs: 100100, endMs: 100300};
    const phone = {deviceId: 'phone', deviceType: 'phone' as const};
    const phoneEvidence = {...evidence, clockId: 'phone-clock', serverEpochMs: 99800};
    const a = verifyTimeAuthorityEvidence(phoneEvidence, 'phone-clock', policy);
    if (!a.accepted) throw Error(a.reason);
    for (let i=0; i<150; i++) {
      const sets = [[80, 120], [120, 160], [160, 200], [200, 240], [240, 280], [280, 320]];
      const deskSpans = sets.filter(() => random(3) !== 0);
      const phoneSpans = sets.filter(() => random(3) !== 0);
      if (!deskSpans.length || !phoneSpans.length) continue;
      const d = qualify(deskSpans.map(([s,e]) => mk(s!,e!)), window);
      const p = qualifyObservations({device: phone, window, revision: 1, anchor:a.verified, policy,
        observations: phoneSpans.map(([s,e]) => mk(s!+200,e!+200,{source:'android',evidenceQuality:'monotonic-bracketed',clockId:'phone-clock'}))});
      const actual = (spans: number[][]) => {
        const points = new Set<number>();
        for (const [s,e] of spans) {
          const start = s! + random(21)-10, end = e! + random(21)-10;
          for(let t=Math.max(100,start); t<Math.min(300,end); t++) points.add(t);
        }
        return points;
      };
      const x=actual(deskSpans), y=actual(phoneSpans);
      const result=aggregateActivityTimeline(window,[device,phone],[d.snapshot,p.snapshot],100).observed!;
      const check=(v:number,b:{lower:number,upper:number})=>{expect(v).toBeGreaterThanOrEqual(b.lower);expect(v).toBeLessThanOrEqual(b.upper);};
      check(x.size+y.size,result.deviceTimeMs);
      check(new Set([...x,...y]).size,result.uniqueActiveTimeMs);
      check([...x].filter(t=>y.has(t)).length,result.phoneDesktopOverlapMs!);
    }
  });
  test('verified expiry cannot be extended by later policy', () => {
    const anchor = verified();
    const longer = {...policy,maxAgeMs:10000};
    expect(evaluateCalibrationStatus(anchor,'era-A',1500,longer).status).toBe('expired');
    expect(alignMonotonicInterval(anchor,'era-A',1500,1600,longer,0,0)).toBeNull();
  });
  test('accepted anchor cannot be mutated or have drift reduced by later policy', () => {
    const anchor = verified({...policy,maxDriftPpm:10000});
    const before = alignMonotonicInterval(anchor,'era-A',100,200,policy,0,0)!;
    expect(before.components.driftMs).toBe(3);
    expect(() => { (anchor.anchor as any).serverErrorMs=500; }).toThrow();
    expect(alignMonotonicInterval(anchor,'era-A',100,200,policy,0,0)).toEqual(before);
  });
  test('pre-era and stale calibration responses cannot replace a current anchor', () => {
    const tracker = new ClockEraTracker();
    tracker.beginEra('era-A',100,100100,'acct','session');
    expect(tracker.installAnchor({...evidence,sentMonoMs:90,receivedMonoMs:110},policy).accepted).toBe(false);
    expect(tracker.installAnchor({...evidence,sentMonoMs:150,receivedMonoMs:160},policy).accepted).toBe(true);
    expect(tracker.installAnchor({...evidence,sentMonoMs:120,receivedMonoMs:130},policy).accepted).toBe(false);
    expect(tracker.currentAnchor!.anchor.receivedMonoMs).toBe(160);
  });
  test('iOS labels cannot bypass the unavailable capability gate', () => {
    const result = qualifyObservations({device:{deviceId:'phone',deviceType:'phone'}, window:{startMs:100000,endMs:100500},
      revision:1,observations:[mk(100,200,{source:'ios'})],anchor:verified(),policy});
    expect(result.status).toBe('unavailable');
    expect(result.snapshot).toBeNull();
  });
  test('non-enumerated reasons never enter diagnostics', () => {
    expect(()=>qualify([mk(100,200,{kind:'unknown-gap', evidenceQuality:'none',reason:'com.instagram.android'})])).toThrow('reason');
  });
  test('wall-only activity is unaligned, not unavailable', () => {
    expect(qualify([mk(100,200,{evidenceQuality:'wall-only',clockId:null,monoStartMs:null,monoEndMs:null})]).status).toBe('unaligned');
  });
});
