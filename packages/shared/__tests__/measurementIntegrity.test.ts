import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { measureActivityTimeline, localDayWindow, measureLocalDay } from '../src';

const window = { startMs: 0, endMs: 600_000 };
const devices = [{ deviceId: 'desk', deviceType: 'desktop' }, { deviceId: 'phone', deviceType: 'phone' }];

function example(offset: number) {
  return devices.map((device, i) => ({
    ...device, window, version: 2, revision: 1, clockUncertaintyMs: 0,
    spans: [
      { state: i ? 'inactive' : 'active', startMs: i * offset, endMs: i * offset + 150_000 },
      { state: i ? 'active' : 'inactive', startMs: i * offset + 150_000, endMs: i * offset + 300_000 },
    ],
  }));
}

test('identical device totals can have five minutes or zero seconds of joint evidence', () => {
  const a = measureActivityTimeline(window, devices, example(0), 4000);
  const b = measureActivityTimeline(window, devices, example(300_000), 4000);
  expect(a.observed).toEqual(b.observed);
  expect(a.integrity.jointCoverageMs).toEqual({ lower: 300_000, upper: 300_000 });
  expect(b.integrity.jointCoverageMs).toEqual({ lower: 0, upper: 0 });
  expect(a.integrity.metrics.phoneDesktopOverlapMs.value).toEqual({ lower: 0, upper: 300_000 });
  expect(b.integrity.metrics.phoneDesktopOverlapMs.value).toBeNull();
  expect(a.integrity.metrics.handoffCandidates.value).toBeNull();
});

test('a UTC observation starting at local midnight belongs to the next day unless uncertainty spills back', () => {
  const startMs = Date.parse('2026-01-01T00:00:00Z'), midnight = startMs + 23 * 3_600_000;
  const report = (clockUncertaintyMs: number) => measureLocalDay('2026-01-01', 'Europe/Copenhagen', devices,
    devices.map(d => ({ ...d, version: 1, revision: 1, clockUncertaintyMs,
      window: { startMs, endMs: startMs + 86_400_000 },
      spans: [{ state: 'active', startMs: midnight, endMs: midnight + 1000 }],
    })), 0).integrity;
  const absent = report(0), uncertain = report(20);
  expect(absent.partitions[1]!.sources[0]).toMatchObject({
    status: 'no-observations', activeMs: null, inactiveMs: null,
  });
  expect(absent.metrics.phoneDesktopOverlapMs.reason).toBe('no-observations');
  expect(uncertain.jointCoverageMs).toEqual({ lower: 0, upper: 20 });
  expect(uncertain.metrics.phoneDesktopOverlapMs.reason).toBe('uncertain-coverage');
  expect(uncertain.metrics.phoneDesktopOverlapMs.value).toBeNull();
});

const load = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name + '.json'), 'utf8'));
const corpus = load('measurement-integrity-v1');
const originals = load('activity-timeline-v1').cases;
for (const c of corpus.cases) {
  test('integrity: ' + c.name, () => {
    const input = originals.find((item: {name: string}) => item.name === c.name);
    const { window, devices, snapshots, maxHandoffGapMs } = input;
    const { integrity: result, observed } = measureActivityTimeline(window, devices, snapshots, maxHandoffGapMs);
    const m = result.metrics;
    expect(observed).toEqual(input.expected.observed);
    expect(result.jointCoverageMs).toEqual(c.joint);
    if (c.classJoint) expect(result.phoneDesktopCoverageMs).toEqual(c.classJoint);
    const length = window.endMs - window.startMs;
    expect(result.jointUnknownMs).toEqual({ lower: length - c.joint.upper, upper: length - c.joint.lower });
    expect(m.phoneDesktopOverlapMs.value).toEqual(c.overlap);
    expect(m.handoffCandidates.value).toBe(c.handoffs);
    expect(m.handoffCandidates.reason).toBe(c.reason);
    expect(m.handoffCandidates.confidence).toBe(c.handoffs === null ? 'none' : c.reason ? 'minimum' : 'exact');
    for (const metric of Object.values(m)) {
      expect(metric.method.length).toBeGreaterThan(0);
      expect(metric.value === null).toBe(metric.availability === 'unavailable');
      expect(metric.confidence === 'exact').toBe(metric.availability === 'complete');
    }
    expect(measureActivityTimeline(window, devices, [...snapshots].reverse(), maxHandoffGapMs).integrity).toEqual(result);
  });
}

for (const { date, zone, window } of corpus.days) {
  test(date + ' ' + zone + ' uses both local midnights', () => {
    expect(localDayWindow(date, zone)).toEqual(window);
    const day = 86400000, rows: Record<string, unknown>[] = [];
    for (let t = Math.floor(window.startMs/day)*day; t < window.endMs; t += day) {
      for (const d of devices) rows.push({ version: 1, revision: 1, ...d, clockUncertaintyMs: 0,
        window: {startMs: t, endMs: t+day}, spans: [{startMs: t, endMs: t+day, state: 'active'}] });
    }
    const length = window.endMs - window.startMs;
    const {integrity: report} = measureLocalDay(date, zone, devices, rows, 1000);
    expect(report.jointCoverageMs).toEqual({lower: length, upper: length});
    expect(report.metrics.phoneDesktopOverlapMs.value).toEqual(report.jointCoverageMs);
    expect(report.metrics.deviceTimeMs.value).toEqual({lower: length*2, upper: length*2});
    if (rows.length > 2) expect(report.metrics.handoffCandidates.value).toBeNull();
    expect(() => measureLocalDay(date, zone, devices, [...rows, {...rows[0], window: {startMs:0,endMs:day}}], 0)).toThrow();
  });
}
for (const [date, zone] of corpus.invalidDays) {
  test('reject ' + date + ' ' + zone, () => expect(() => localDayWindow(date, zone)).toThrow());
}
