/**
 * Phase 3D.5 — resolvePhoneMetrics / withResolvedPhoneMetrics tests.
 *
 * Contract under test:
 *   - exactly ONE payload is selected per session (never summed → no
 *     double counting during migration)
 *   - newest valid lastUpdated wins across the legacy mirror and the
 *     per-device map
 *   - ties keep the LEGACY mirror (logProtocolSession injects protocol
 *     break events into phoneMetrics.break_events)
 *   - malformed entries are ignored, never fatal
 */

import {
  resolvePhoneMetrics,
  resolveProtocolBreakEvents,
  withResolvedPhoneMetrics,
} from '../src/phoneMetricsResolution';
import type { SessionDocument, StoredPhoneSyncPayload } from '../src/types';

function makePayload(lastUpdated: string | undefined, marker: string) {
  // Structurally valid payload (Phase 3D review hardening: the resolver
  // rejects malformed candidates that lack required fields).
  return {
    date: '2026-12-23',
    deviceId: `device-${marker}`,
    platform: 'android',
    lastUpdated,
    hourlyLoad: Array(24).fill(0),
    cognitiveLoadPct: 10,
    cognitiveDebt: 10, wmCapacityRemaining: 90, residueAtEOD: 0.1,
    totalScreenTime: 1, totalPickups: 2, switchVelocityPeak: 3, peakLoadHour: 10,
    timezone: 'Europe/Copenhagen', schemaVersion: 2,
    categoryBreakdown: { productive: 100, tools: 0, entertainment: 0, social: 0, passiveWaste: 0 },
    break_events: [],
    totalSwitches: marker.length,
  } as unknown as StoredPhoneSyncPayload;
}

function session(partial: Partial<SessionDocument>): SessionDocument {
  return { date: '2026-12-23', ...partial };
}

describe('resolvePhoneMetrics', () => {
  test('returns undefined when the session carries no phone data', () => {
    expect(resolvePhoneMetrics(session({}))).toBeUndefined();
    expect(resolvePhoneMetrics(undefined)).toBeUndefined();
    expect(resolvePhoneMetrics(null)).toBeUndefined();
  });

  test('legacy-only documents (pre-migration) resolve to the mirror', () => {
    const legacy = makePayload('2026-12-23T10:00:00Z', 'legacy');
    const s = session({ phoneMetrics: legacy });
    expect(resolvePhoneMetrics(s)).toBe(legacy);
  });

  test('map-only documents resolve to the newest entry', () => {
    const older = makePayload('2026-12-23T08:00:00Z', 'old');
    const newer = makePayload('2026-12-23T09:00:00Z', 'new');
    const s = session({
      phoneMetricsByDevice: { [older.deviceId]: older, [newer.deviceId]: newer },
    });
    expect(resolvePhoneMetrics(s)).toBe(newer);
  });

  test('ties keep the legacy mirror (preserves protocol-injected break_events)', () => {
    const legacy = makePayload('2026-12-23T10:00:00Z', 'same');
    const mapped = makePayload('2026-12-23T10:00:00Z', 'same');
    const s = session({
      phoneMetrics: legacy,
      phoneMetricsByDevice: { [mapped.deviceId]: mapped },
    });
    expect(resolvePhoneMetrics(s)).toBe(legacy);
  });

  test('newer legacy mirror beats an older map entry (stale-device case)', () => {
    const legacy = makePayload('2026-12-23T12:00:00Z', 'fresh-legacy');
    const stale = makePayload('2026-12-23T06:00:00Z', 'stale-map');
    const s = session({
      phoneMetrics: legacy,
      phoneMetricsByDevice: { [stale.deviceId]: stale },
    });
    expect(resolvePhoneMetrics(s)).toBe(legacy);
  });

  test('newer map entry beats an older legacy mirror', () => {
    const legacy = makePayload('2026-12-23T06:00:00Z', 'old-legacy');
    const fresh = makePayload('2026-12-23T12:00:00Z', 'fresh-map');
    const s = session({
      phoneMetrics: legacy,
      phoneMetricsByDevice: { [fresh.deviceId]: fresh },
    });
    expect(resolvePhoneMetrics(s)).toBe(fresh);
  });

  test('invalid or missing lastUpdated is treated as oldest, never fatal', () => {
    const bogus = makePayload('not-a-timestamp', 'bogus');
    const valid = makePayload('2026-12-23T01:00:00Z', 'valid');
    const missing = makePayload(undefined, 'missing');
    const s = session({
      phoneMetrics: bogus,
      phoneMetricsByDevice: { [valid.deviceId]: valid, [missing.deviceId]: missing },
    });
    expect(resolvePhoneMetrics(s)).toBe(valid);
  });

  test('malformed map entries are ignored', () => {
    const good = makePayload('2026-12-23T09:00:00Z', 'good');
    const s = session({
      phoneMetricsByDevice: {
        dev1: null as unknown as StoredPhoneSyncPayload,
        dev2: [] as unknown as StoredPhoneSyncPayload,
        [good.deviceId]: good,
      } as Record<string, StoredPhoneSyncPayload>,
    });
    expect(resolvePhoneMetrics(s)).toBe(good);
  });

  test('REVIEW FIX: future-dated bogus entry cannot outbid valid devices',
    () => {
      // Reviewer repro: { bogus: { lastUpdated: '2099-…' } } is a Map with a
      // parseable timestamp — without structural validation it beat both
      // valid phones and starved the merge pipeline.
      const phoneA = makePayload('2026-12-23T08:00:00Z', 'a');
      const phoneB = makePayload('2026-12-23T09:00:00Z', 'b');
      const bogus = { lastUpdated: '2099-12-23T10:00:00Z' };
      const s = session({
        phoneMetricsByDevice: {
          [phoneA.deviceId]: phoneA,
          [phoneB.deviceId]: phoneB,
          bogus: bogus as unknown as StoredPhoneSyncPayload,
        },
      });
      expect(resolvePhoneMetrics(s)).toBe(phoneB);
    });

  test('malformed legacy mirror does not shadow a valid device entry', () => {
    const good = makePayload('2026-12-23T09:00:00Z', 'good');
    const broken = {
      ...makePayload('2026-12-23T12:00:00Z', 'broken'),
      hourlyLoad: 'not-an-array',
    };
    const s = session({
      phoneMetrics: broken as unknown as StoredPhoneSyncPayload,
      phoneMetricsByDevice: { [good.deviceId]: good },
    });
    expect(resolvePhoneMetrics(s)).toBe(good);
  });

  test('all candidates malformed → undefined (never a guess)', () => {
    const s = session({
      phoneMetrics: { lastUpdated: '2099-01-01T00:00:00Z' } as unknown as StoredPhoneSyncPayload,
      phoneMetricsByDevice: {
        bogus: { lastUpdated: '2098-01-01T00:00:00Z' } as unknown as StoredPhoneSyncPayload,
      },
    });
    expect(resolvePhoneMetrics(s)).toBeUndefined();
  });

  test.each([
    { hourlyLoad: Array(24).fill('invalid') },
    { hourlyLoad: Array(24).fill(Infinity) },
    { hourlyLoad: Array(24).fill(NaN) },
    { totalScreenTime: -1 },
    { categoryBreakdown: undefined },
    { date: '2026-12-22' },
    { deviceId: 'impostor' },
  ])('newer malformed mapped snapshot cannot suppress a valid phone (%j)', patch => {
    const good = makePayload('2026-12-23T09:00:00Z', 'good');
    const bad = { ...makePayload('2026-12-23T12:00:00Z', 'bad'), ...patch };
    expect(resolvePhoneMetrics(session({
      phoneMetricsByDevice: { [good.deviceId]: good, 'device-bad': bad as StoredPhoneSyncPayload },
    }))).toBe(good);
  });

  test('empty map with no legacy → undefined', () => {
    expect(
      resolvePhoneMetrics(session({ phoneMetricsByDevice: {} })),
    ).toBeUndefined();
  });
});

describe('withResolvedPhoneMetrics', () => {
  test('shallow-copies the session, replacing only phoneMetrics', () => {
    const legacy = makePayload('2026-12-23T06:00:00Z', 'old');
    const fresh = makePayload('2026-12-23T12:00:00Z', 'new');
    const original = session({
      phoneMetrics: legacy,
      phoneMetricsByDevice: { [fresh.deviceId]: fresh },
      combinedLoad: 42,
      dualFragmentation: 3,
    });

    const resolved = withResolvedPhoneMetrics(original);

    expect(resolved).not.toBe(original); // new object
    expect(resolved.phoneMetrics).toBe(fresh); // replaced with winner
    // Everything else passes through untouched.
    expect(resolved.combinedLoad).toBe(42);
    expect(resolved.dualFragmentation).toBe(3);
    expect(resolved.phoneMetricsByDevice).toEqual(original.phoneMetricsByDevice);
    expect(resolved.date).toBe(original.date);
    // Original document is never mutated.
    expect(original.phoneMetrics).toBe(legacy);
  });

  test('session without phone data resolves to phoneMetrics: undefined', () => {
    const original = session({ combinedLoad: 7 });
    const resolved = withResolvedPhoneMetrics(original);
    expect(resolved.phoneMetrics).toBeUndefined();
    expect(resolved.combinedLoad).toBe(7);
  });
});


test('a later phone upload does not erase a historical protocol event in the before snapshot', () => {
  const br = {
    start_time: '2026-12-23T08:00:00Z', end_time: '2026-12-23T08:05:00Z',
    activity_type: 'STRUCTURED' as const, duration_minutes: 5,
    debt_before: 20, debt_after: 10, pts_recovered: 10, efficiency_pct: 50,
  };
  const old = session({ phoneMetrics: { ...makePayload('2026-12-23T08:05:00Z', 'old'), break_events: [br] } });
  const next = session({ phoneMetrics: makePayload('2026-12-23T10:00:00Z', 'new') });
  expect(resolveProtocolBreakEvents(next, old)).toEqual([br]);
  expect(resolveProtocolBreakEvents({ ...next, protocolBreakEvents: [br] }, old)).toEqual([br]);
});
