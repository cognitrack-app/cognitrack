import type { ActivitySnapshot, TimeBounds, TimelineDevice, TimelineWindow } from './activityTimeline';
import { bound, duration, intersect, union } from './timelineIntervals';

type Interval = TimelineWindow;
type Status = 'missing' | 'no-observations' | 'unaligned' | 'aligned';
type Reason = Exclude<Status, 'aligned'> | 'no-devices' | 'device-class-absent' |
  'no-shared-coverage' | 'uncertain-coverage' | 'incomplete-evidence' |
  'independent-brackets' | 'insufficient-devices' | 'partition-boundary' | 'ambiguous-transitions';
type Metric<T> = {
  method: string;
  availability: 'complete' | 'partial' | 'unavailable';
  confidence: 'exact' | 'bounded' | 'minimum' | 'none';
  reason: Reason | null;
  value: T | null;
};
interface Source extends TimelineDevice {
  status: Status;
  revision: number | null;
  version: number | null;
  clockUncertaintyMs: number | null;
  coverageMs: TimeBounds;
  unknownMs: TimeBounds;
  activeMs: TimeBounds | null;
  inactiveMs: TimeBounds | null;
}
export interface MeasurementIntegrity {
  version: 1;
  window: TimelineWindow;
  maxHandoffGapMs: number;
  partitions: { window: TimelineWindow; sources: Source[] }[];
  jointCoverageMs: TimeBounds;
  jointUnknownMs: TimeBounds;
  phoneDesktopCoverageMs: TimeBounds | null;
  metrics: {
    deviceTimeMs: Metric<TimeBounds>;
    uniqueActiveTimeMs: Metric<TimeBounds>;
    phoneActiveTimeMs: Metric<TimeBounds>;
    desktopActiveTimeMs: Metric<TimeBounds>;
    phoneDesktopOverlapMs: Metric<TimeBounds>;
    handoffCandidates: Metric<number>;
    phoneDesktopHandoffCandidates: Metric<number>;
  };
}

type Part = {
  window: TimelineWindow;
  latest: Map<string, ActivitySnapshot>;
  handoffs: number;
  crossClass: number;
  ambiguous: boolean;
};

const bounds = (lower: number, upper: number): TimeBounds => ({ lower, upper });
const complement = (total: number, x: TimeBounds) => bounds(total - x.upper, total - x.lower);
const all = (sets: Interval[][]) => sets.length ? sets.reduce(intersect) : [];
const unavailable = (method: string, reason: Reason): Metric<never> =>
  ({ method, availability: 'unavailable', confidence: 'none', reason, value: null });

/** Projection precedes clipping and union. In particular two independent
 * brackets touching at their nominal endpoints do not prove continuous use. */
function project(device: TimelineDevice, { window, latest }: Part) {
  const snapshot = latest.get(device.deviceId);
  const u = snapshot?.clockUncertaintyMs ?? null;
  const spans = snapshot && u !== null ? snapshot.spans : [];
  function intervals(state: 'active' | 'inactive') {
    const rows = spans.filter(s => s.state === state);
    const certain = bound(rows, window, u ?? 0, false);
    const possible = bound(rows, window, u ?? 0, true);
    return { certain, possible, range: bounds(duration(certain), duration(possible)) };
  }
  const on = intervals('active'), off = intervals('inactive');
  const certain = union([...on.certain, ...off.certain]);
  const possible = union([...on.possible, ...off.possible]);
  const coverageMs = bounds(duration(certain), duration(possible));
  const status: Status = !snapshot ? 'missing' : !snapshot.spans.length ? 'no-observations'
    : u === null ? 'unaligned' : possible.length ? 'aligned' : 'no-observations';
  const source: Source = {
    ...device, status, revision: snapshot?.revision ?? null, version: snapshot?.version ?? null,
    clockUncertaintyMs: u, coverageMs, unknownMs: complement(window.endMs - window.startMs, coverageMs),
    activeMs: status === 'aligned' ? on.range : null, inactiveMs: status === 'aligned' ? off.range : null,
  };
  return { source, certain, possible, active: on.certain, inactive: off.certain };
}

/** Values bound the entire requested window, including evidence gaps.
 * For a union, one active source proves presence but every source must be
 * inactive to rule it out. The overlap reverses that rule across classes. */
export function explainMeasurements(window: TimelineWindow, devices: TimelineDevice[],
    parts: Part[], maxHandoffGapMs: number): MeasurementIntegrity {
  const length = window.endMs - window.startMs;
  const slices = parts.map(p => devices.map(d => project(d, p)));
  const rows = devices.map((device, i) => {
    const pieces = slices.map(slice => slice[i]!);
    return { ...device, sources: pieces.map(p => p.source),
      certain: pieces.flatMap(p => p.certain), possible: pieces.flatMap(p => p.possible),
      active: pieces.flatMap(p => p.active), inactive: pieces.flatMap(p => p.inactive) };
  });
  const jointCoverageMs = bounds(duration(all(rows.map(d => d.certain))), duration(all(rows.map(d => d.possible))));
  const phones = rows.filter(d => d.deviceType === 'phone');
  const desktops = rows.filter(d => d.deviceType === 'desktop');
  function blocker(group: typeof rows): Reason | null {
    if (!rows.length) return 'no-devices';
    if (!group.length) return 'device-class-absent';
    const absent = group.filter(d => !d.possible.length);
    for (const reason of ['unaligned', 'no-observations', 'missing'] as const) {
      if (absent.some(d => d.sources.some(s => s.status === reason))) return reason;
    }
    return absent.length ? 'no-observations' : null;
  }
  function time(method: string, reason: Reason | null, lower: number, upper: number): Metric<TimeBounds> {
    if (reason) return unavailable(method, reason);
    const exact = lower === upper;
    return { method, availability: exact ? 'complete' : 'partial', confidence: exact ? 'exact' : 'bounded',
      reason: exact ? null : 'incomplete-evidence', value: bounds(lower, upper) };
  }
  function groupMetrics(group: typeof rows) {
    const active = union(group.flatMap(d => d.active));
    const inactive = all(group.map(d => d.inactive));
    const coverage = union(group.flatMap(d => d.certain));
    const possible = union(group.flatMap(d => d.possible));
    const reason = blocker(group) ?? (!coverage.length ? 'uncertain-coverage' : null);
    return { active, inactive, coverage, possible, reason,
      metric: time('union-active', reason, duration(active), length - duration(inactive)) };
  }
  const phone = groupMetrics(phones), desktop = groupMetrics(desktops), overall = groupMetrics(rows);
  const missingClass = !phones.length || !desktops.length;
  const phoneDesktopCoverageMs = missingClass ? null : bounds(
    duration(intersect(phone.coverage, desktop.coverage)), duration(intersect(phone.possible, desktop.possible)));
  function overlapBlocker(): Reason | null {
    if (!phoneDesktopCoverageMs) return rows.length ? 'device-class-absent' : 'no-devices';
    if (!phoneDesktopCoverageMs.upper) return 'no-shared-coverage';
    return phoneDesktopCoverageMs.lower ? null : 'uncertain-coverage';
  }
  const overlapReason = blocker(rows) ?? overlapBlocker();
  const overlap = time('intersection-of-class-unions', overlapReason,
    duration(intersect(phone.active, desktop.active)), length - duration(union([...phone.inactive, ...desktop.inactive])));
  const sum = time('sum-per-installation', overall.reason,
    rows.reduce((n, d) => n + duration(d.active), 0), rows.reduce((n, d) => n + length - duration(d.inactive), 0));

  function candidates(crossClass: boolean): Metric<number> {
    const method = 'ordered-stop-start';
    const blocked = blocker(rows) ?? (rows.length < 2 ? 'insufficient-devices' :
      crossClass && missingClass ? 'device-class-absent' :
      rows.some(d => d.sources.some(s => s.version === 2)) ? 'independent-brackets' : null);
    if (blocked) return unavailable(method, blocked);
    const count = parts.reduce((n, p) => n + (crossClass ? p.crossClass : p.handoffs), 0);
    const reason = parts.some(p => p.ambiguous) ? 'ambiguous-transitions' :
      parts.length > 1 ? 'partition-boundary' : !jointCoverageMs.upper ? 'no-shared-coverage' :
      jointCoverageMs.lower < length ? 'incomplete-evidence' : null;
    // A qualified pair can survive gaps elsewhere. Absence of such a pair
    // cannot establish a zero count for a partially observed window.
    if (reason && !count) return unavailable(method, reason);
    return { method, availability: reason ? 'partial' : 'complete', confidence: reason ? 'minimum' : 'exact',
      reason, value: count };
  }
  return {
    version: 1, window, maxHandoffGapMs,
    partitions: parts.map((p, i) => ({ window: p.window, sources: slices[i]!.map(d => d.source) })),
    jointCoverageMs, jointUnknownMs: complement(length, jointCoverageMs), phoneDesktopCoverageMs,
    metrics: { deviceTimeMs: sum, uniqueActiveTimeMs: overall.metric, phoneActiveTimeMs: phone.metric,
      desktopActiveTimeMs: desktop.metric, phoneDesktopOverlapMs: overlap,
      handoffCandidates: candidates(false), phoneDesktopHandoffCandidates: candidates(true) },
  };
}
