import { readFileSync } from 'fs';
import { join } from 'path';
import { aggregateActivityTimeline, alignMonotonicTimestamp, applyActivitySnapshot } from '../src/metrics/activityTimeline';

const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/activity-timeline-v1.json'), 'utf8'));

describe('activity timeline contract', () => {
  for (const c of fixture.cases) {
    test(c.name, () => {
      expect(aggregateActivityTimeline(c.window, c.devices, c.snapshots, c.maxHandoffGapMs)).toEqual(c.expected);
      expect(aggregateActivityTimeline(c.window, c.devices, [...c.snapshots].reverse(), c.maxHandoffGapMs)).toEqual(c.expected);
    });
  }
  for (const c of fixture.invalid) {
    test('rejects ' + c.name, () => {
      expect(() => aggregateActivityTimeline(c.window, c.devices, c.snapshots, c.maxHandoffGapMs)).toThrow();
    });
  }
  test('pure replay contract replaces newer snapshots, ignores stale and duplicates, rejects equivocation', () => {
    const [old, latest, equivalent] = fixture.cases.find((c: any) => c.name.startsWith('late stale')).snapshots;
    const first = applyActivitySnapshot(null, old);
    const next = applyActivitySnapshot(first, latest);
    expect(next.revision).toBe(2);
    expect(next.spans).toEqual([{ startMs: 10, endMs: 40, state: 'active' }]);
    expect(applyActivitySnapshot(next, old)).toEqual(next);
    expect(applyActivitySnapshot(next, equivalent)).toEqual(next);
    expect(() => applyActivitySnapshot(next, { ...equivalent, spans: [{ startMs: 10, endMs: 41, state: 'active' }] })).toThrow();
    expect(() => applyActivitySnapshot(next, { ...equivalent, deviceId: 'different' })).toThrow();
  });
  const anchor = { clockId: 'boot-A', sentMonoMs: 1000, receivedMonoMs: 1100, serverEpochMs: 100000, serverErrorMs: 5 };
  const policy = { maxRoundTripMs: 200, maxAgeMs: 10000, maxDriftPpm: 1000 };
  test('clock alignment is bounded by round trip, declared server error, drift and integer rounding', () => {
    expect(alignMonotonicTimestamp(anchor, 'boot-A', 2100, policy)).toEqual({ epochMs: 101050, uncertaintyMs: 58 });
  });
  test('clock reset, old samples, unknown server accuracy and excessive round trip cannot assert alignment', () => {
    expect(alignMonotonicTimestamp(anchor, 'boot-B', 2100, policy)).toBeNull();
    expect(alignMonotonicTimestamp(anchor, 'boot-A', 1050, policy)).toBeNull();
    expect(alignMonotonicTimestamp(anchor, 'boot-A', 12000, policy)).toBeNull();
    expect(alignMonotonicTimestamp({ ...anchor, serverErrorMs: null }, 'boot-A', 2100, policy)).toBeNull();
    expect(alignMonotonicTimestamp({ ...anchor, receivedMonoMs: 1300 }, 'boot-A', 2100, policy)).toBeNull();
  });
  test('odd round-trip midpoint and fractional drift round outwards independently', () => {
    expect(alignMonotonicTimestamp({ ...anchor, receivedMonoMs: 1101 }, 'boot-A', 1101, policy))
      .toEqual({ epochMs: 100051, uncertaintyMs: 58 });
  });

  test('clock conversion retains millisecond precision even for a large monotonic tick', () => {
    const sentMonoMs = Number.MAX_SAFE_INTEGER - 2000;
    expect(alignMonotonicTimestamp({ ...anchor, sentMonoMs, receivedMonoMs: sentMonoMs + 100, serverEpochMs: 100001 },
      'boot-A', sentMonoMs + 1101, policy)).toEqual({ epochMs: 101052, uncertaintyMs: 58 });
  });

  test('observation bounds contain an independent per-millisecond oracle across clock offsets', () => {
    let seed = 505;
    const random = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed; };
    const window = { startMs: 0, endMs: 24 };
    const devices = [{ deviceId: 'phone-A', deviceType: 'phone' }, { deviceId: 'phone-B', deviceType: 'phone' }, { deviceId: 'desktop-A', deviceType: 'desktop' }];
    for (let n = 0; n < 64; n++) {
      const flags = devices.map(() => Array.from({ length: 24 }, () => (random() >>> 24) % 3)); // 0 unknown,1 inactive,2 active
      flags.forEach(row => { row[0] = 1; });
      const u = n % 3;
      const snapshots = devices.map((d, i) => ({
        version: 1, ...d, window, revision: 1, clockUncertaintyMs: u,
        spans: flags[i]!.flatMap((f, t) => f === 0 ? [] : [{ startMs: t, endMs: t + 1, state: f === 2 ? 'active' : 'inactive' }]),
      }));
      const result = aggregateActivityTimeline(window, devices, snapshots, 10).observed!;
      for (let a = -u; a <= u; a++) for (let b = -u; b <= u; b++) for (let c = -u; c <= u; c++) {
        const offsets = [a, b, c];
        let count = 0, unique = 0, phone = 0, desktop = 0, overlap = 0;
        for (let t = 0; t < 24; t++) {
          const active = flags.map((row, i) => row[t - offsets[i]!] === 2);
          count += active.filter(Boolean).length;
          unique += Number(active.some(Boolean));
          phone += Number(active[0] || active[1]); desktop += Number(active[2]);
          overlap += Number((active[0] || active[1]) && active[2]);
        }
        for (const [bounds, actual] of [[result.deviceTimeMs, count], [result.uniqueActiveTimeMs, unique], [result.phoneActiveTimeMs, phone], [result.desktopActiveTimeMs, desktop], [result.phoneDesktopOverlapMs, overlap]] as const) {
          expect(bounds!.lower).toBeLessThanOrEqual(actual);
          expect(bounds!.upper).toBeGreaterThanOrEqual(actual);
          if (u === 0) expect(bounds).toEqual({ lower: actual, upper: actual });
        }
      }
    }
  });
  test('oversized aggregate data is rejected before processing all intervals', () => {
    const window = { startMs: 0, endMs: 100 };
    const devices = Array.from({ length: 5 }, (_, i) => ({ deviceId: 'device-' + i, deviceType: 'desktop' }));
    const snapshots = devices.map(d => ({
      version: 1, ...d, window, revision: 1, clockUncertaintyMs: 0,
      spans: Array.from({ length: 50000 }, () => ({ startMs: 0, endMs: 1, state: 'active' })),
    }));
    expect(() => aggregateActivityTimeline(window, devices, snapshots, 10)).toThrow('input limits');
  });

});
