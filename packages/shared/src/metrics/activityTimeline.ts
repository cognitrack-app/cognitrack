/**
 * Local-only observed activity contract. All intervals are half-open [start,end)
 * on an explicit absolute-time window. Missing intervals are unknown, not idle.
 * No application identity, screen content or Firebase transport belongs here.
 */
export interface TimelineWindow { startMs: number; endMs: number }
export interface TimelineDevice { deviceId: string; deviceType: 'phone' | 'desktop' }
export interface ActivitySpan extends TimelineWindow { state: 'active' | 'inactive' }
export interface ActivitySnapshot extends TimelineDevice {
  /** v1: coherent canonical spans; v2: independent evidence brackets.
   * v2 preserves nominal endpoints, including those outside the reporting
   * window whose uncertainty reaches it. Never merge before projection. */
  version: 1 | 2;
  window: TimelineWindow;
  revision: number;
  clockUncertaintyMs: number | null;
  spans: ActivitySpan[];
}
export interface TimeBounds { lower: number; upper: number }
export interface TimelineCoverage {
  deviceId: string;
  status: 'missing' | 'no-observations' | 'unaligned' | 'aligned';
  observedMs: number | null;
  certainObservedMs: number | null;
}
export interface ObservedTimelineMetrics {
  deviceTimeMs: TimeBounds;
  uniqueActiveTimeMs: TimeBounds;
  phoneActiveTimeMs: TimeBounds | null;
  desktopActiveTimeMs: TimeBounds | null;
  phoneDesktopOverlapMs: TimeBounds | null;
  handoffCandidates: number;
  phoneDesktopHandoffCandidates: number;
}
export interface TimelineResult { coverage: TimelineCoverage[]; observed: ObservedTimelineMetrics | null }

const MAX_WINDOW_MS = 26 * 3600000; // accommodates a 25h local DST day
const MAX_EPOCH_MS = 253402300799999;
const MAX_DEVICES = 32;
const MAX_SPANS = 50_000;
const MAX_TOTAL_SPANS = 200_000;
const MAX_SNAPSHOTS = MAX_DEVICES * 4; // callers load latest snapshots, not unbounded history
const MAX_HANDOFF_GAP_MS = 60_000;

function invalid(message: string): never { throw new Error('Invalid activity timeline: ' + message); }
function object(v: unknown, keys: string[]): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return invalid('expected record');
  const obj = v as Record<string, unknown>;
  if (Object.keys(obj).length !== keys.length || keys.some(k => !Object.prototype.hasOwnProperty.call(obj, k))) {
    return invalid('unexpected or missing fields');
  }
  return obj;
}
function integer(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function id(v: unknown): v is string { return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v); }
function parseWindow(v: unknown): TimelineWindow {
  const x = object(v, ['startMs', 'endMs']);
  if (!integer(x.startMs, 0, MAX_EPOCH_MS) || !integer(x.endMs, 0, MAX_EPOCH_MS) ||
    x.endMs <= x.startMs || x.endMs - x.startMs > MAX_WINDOW_MS) return invalid('window');
  return { startMs: x.startMs, endMs: x.endMs };
}
function parseIdentity(deviceId: unknown, deviceType: unknown): TimelineDevice {
  if (!id(deviceId) || (deviceType !== 'phone' && deviceType !== 'desktop')) return invalid('device identity');
  return { deviceId, deviceType };
}
function sameWindow(a: TimelineWindow, b: TimelineWindow): boolean {
  return a.startMs === b.startMs && a.endMs === b.endMs;
}
const order = (a: TimelineWindow, b: TimelineWindow): number => a.startMs - b.startMs || a.endMs - b.endMs;
function duration(intervals: TimelineWindow[]): number {
  return intervals.reduce((sum, i) => sum + i.endMs - i.startMs, 0);
}

/** Strict wire-shaped decoder before any aggregation. Duplicate agreeing
 * spans coalesce; contradictory state evidence cannot be silently resolved. */
export function parseActivitySnapshot(value: unknown): ActivitySnapshot {
  const x = object(value, ['version', 'deviceId', 'deviceType', 'window', 'revision', 'clockUncertaintyMs', 'spans']);
  const device = parseIdentity(x.deviceId, x.deviceType);
  const window = parseWindow(x.window);
  if ((x.version !== 1 && x.version !== 2) || !integer(x.revision, 1, Number.MAX_SAFE_INTEGER) ||
    !(x.clockUncertaintyMs === null || integer(x.clockUncertaintyMs, 0, MAX_WINDOW_MS)) ||
    !Array.isArray(x.spans) || x.spans.length > MAX_SPANS) return invalid('snapshot metadata');
  const version = x.version;
  const u = x.clockUncertaintyMs;
  if (version === 2 && u === null) return invalid('independent evidence requires alignment');
  const sorted = x.spans.map((v: unknown): ActivitySpan => {
    const s = object(v, ['startMs', 'endMs', 'state']);
    if (!integer(s.startMs, 0, MAX_EPOCH_MS) || !integer(s.endMs, 0, MAX_EPOCH_MS) ||
      s.endMs <= s.startMs || (s.state !== 'active' && s.state !== 'inactive') ||
      (version === 1 && (s.startMs < window.startMs || s.endMs > window.endMs)) ||
      (version === 2 && (s.endMs - s.startMs > MAX_WINDOW_MS || s.endMs + u! <= window.startMs ||
        s.startMs - u! >= window.endMs))) return invalid('span');
    return { startMs: s.startMs, endMs: s.endMs, state: s.state };
  }).sort(order);
  const spans: ActivitySpan[] = [];
  let activeEnd = -1, inactiveEnd = -1;
  for (const s of sorted) {
    if (version === 2) {
      // Detect contradictions even when nested agreeing spans precede a conflict.
      if (s.state === 'active') {
        if (s.startMs < inactiveEnd) return invalid('contradictory spans');
        activeEnd = Math.max(activeEnd, s.endMs);
      } else {
        if (s.startMs < activeEnd) return invalid('contradictory spans');
        inactiveEnd = Math.max(inactiveEnd, s.endMs);
      }
      const last = spans[spans.length - 1];
      if (!last || last.startMs !== s.startMs || last.endMs !== s.endMs || last.state !== s.state) spans.push({ ...s });
      continue;
    }
    const last = spans[spans.length - 1];
    if (last && s.startMs < last.endMs && s.state !== last.state) return invalid('contradictory spans');
    if (last && s.startMs <= last.endMs && s.state === last.state) last.endMs = Math.max(last.endMs, s.endMs);
    else spans.push({ ...s });
  }
  return { version, ...device, window, revision: x.revision, clockUncertaintyMs: x.clockUncertaintyMs, spans };
}
function sameSnapshot(a: ActivitySnapshot, b: ActivitySnapshot): boolean {
  return a.version === b.version && a.clockUncertaintyMs === b.clockUncertaintyMs && a.spans.length === b.spans.length &&
    a.spans.every((s, i) => s.startMs === b.spans[i]!.startMs && s.endMs === b.spans[i]!.endMs && s.state === b.spans[i]!.state);
}
function chooseLatest(a: ActivitySnapshot, b: ActivitySnapshot): ActivitySnapshot {
  if (a.deviceId !== b.deviceId || a.deviceType !== b.deviceType || !sameWindow(a.window, b.window)) return invalid('snapshot identity changed');
  if (a.revision === b.revision) {
    if (!sameSnapshot(a, b)) return invalid('conflicting same revision');
    return a;
  }
  return a.revision > b.revision ? a : b;
}
/** Replacement, never additive replay. Persistence must make this operation
 * atomic and allocate monotonic revisions; this pure function is not a DB. */
export function applyActivitySnapshot(existing: unknown, incoming: unknown): ActivitySnapshot {
  const next = parseActivitySnapshot(incoming);
  return existing === null ? next : chooseLatest(parseActivitySnapshot(existing), next);
}

function union(intervals: TimelineWindow[]): TimelineWindow[] {
  const result: TimelineWindow[] = [];
  for (const x of [...intervals].sort(order)) {
    const last = result[result.length - 1];
    if (last && x.startMs <= last.endMs) last.endMs = Math.max(last.endMs, x.endMs);
    else result.push({ ...x });
  }
  return result;
}
function intersect(a: TimelineWindow[], b: TimelineWindow[]): TimelineWindow[] {
  const result: TimelineWindow[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const left = a[i]!, right = b[j]!;
    const startMs = Math.max(left.startMs, right.startMs), endMs = Math.min(left.endMs, right.endMs);
    if (endMs > startMs) result.push({ startMs, endMs });
    if (left.endMs <= right.endMs) i++;
    else j++;
  }
  return result;
}
function bound(spans: ActivitySpan[], w: TimelineWindow, uncertainty: number, upper: boolean): TimelineWindow[] {
  const shift = upper ? -uncertainty : uncertainty;
  return union(spans.flatMap(s => {
    const startMs = Math.max(w.startMs, s.startMs + shift), endMs = Math.min(w.endMs, s.endMs - shift);
    return endMs > startMs ? [{ startMs, endMs }] : [];
  }));
}

type AlignedSnapshot = ActivitySnapshot & { clockUncertaintyMs: number };
type Transition = { source: AlignedSnapshot; at: number; kind: 'start' | 'stop'; idle: ActivitySpan };
function observedTransitions(source: AlignedSnapshot): Transition[] {
  const result: Transition[] = [];
  for (let i = 1; i < source.spans.length; i++) {
    const a = source.spans[i - 1]!, b = source.spans[i]!;
    if (a.endMs !== b.startMs || a.state === b.state) continue;
    const active = a.state === 'active' ? a : b;
    if (active.endMs - active.startMs <= 2 * source.clockUncertaintyMs) continue;
    result.push({ source, at: b.startMs, kind: a.state === 'active' ? 'stop' : 'start', idle: a.state === 'inactive' ? a : b });
  }
  return result;
}
/** Search canonical disjoint spans; only definite inactivity is evidence. */
function coversInactive(source: AlignedSnapshot, from: number, to: number): boolean {
  const u = source.clockUncertaintyMs;
  let lo = 0, hi = source.spans.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (source.spans[mid]!.startMs <= from - u) lo = mid + 1; else hi = mid;
  }
  const span = source.spans[lo - 1];
  return !!span && span.state === 'inactive' && span.startMs + u <= from && span.endMs - u > to;
}
/** A candidate is a proven ordered stop/start of different installations,
 * with positive observed activity and definite inactivity evidence through
 * the handoff. Adjacent boundaries prevent pairing across intervening changes.
 * This intentionally misses ambiguous transitions; it never measures attention. */
function handoffs(sources: AlignedSnapshot[], maxGap: number): { handoffCandidates: number; phoneDesktopHandoffCandidates: number } {
  // Independent brackets do not establish consecutive shared boundaries. Until
  // a transition evidence contract exists, do not assert any handoff candidates.
  if (sources.some(s => s.version === 2)) return { handoffCandidates: 0, phoneDesktopHandoffCandidates: 0 };
  const transitions = sources.flatMap(observedTransitions).sort((a, b) => a.at - b.at ||
    (a.kind === b.kind ? 0 : a.kind === 'stop' ? -1 : 1));
  let handoffCandidates = 0, phoneDesktopHandoffCandidates = 0;
  for (let i = 0; i + 1 < transitions.length; i++) {
    const a = transitions[i]!, b = transitions[i + 1]!;
    if (a.kind !== 'stop' || b.kind !== 'start' || a.source.deviceId === b.source.deviceId) continue;
    // Three or more tied boundaries are ambiguous regardless of sort order.
    if (transitions[i - 1]?.at === a.at || transitions[i + 2]?.at === b.at) continue;
    const ua = a.source.clockUncertaintyMs, ub = b.source.clockUncertaintyMs;
    const earliestStop = a.at - ua, latestStart = b.at + ub;
    if (a.at + ua > b.at - ub || latestStart - earliestStop > maxGap ||
      a.idle.endMs - ua <= latestStart || b.idle.startMs + ub >= earliestStop) continue;
    if (!sources.every(s => s === a.source || s === b.source || coversInactive(s, earliestStop, latestStart))) continue;
    handoffCandidates++;
    if (a.source.deviceType !== b.source.deviceType) phoneDesktopHandoffCandidates++;
  }
  return { handoffCandidates, phoneDesktopHandoffCandidates };
}

/** Aggregate only an account-scoped, explicitly expected set of installations.
 * Bounds describe supplied observations, not the unobserved parts of the day.
 * A missing or unaligned expected source makes the joint result unavailable. */
export function aggregateActivityTimeline(windowInput: unknown, devicesInput: unknown, snapshotsInput: unknown, gapInput: unknown): TimelineResult {
  const w = parseWindow(windowInput);
  if (!Array.isArray(devicesInput) || devicesInput.length > MAX_DEVICES || !Array.isArray(snapshotsInput) ||
    snapshotsInput.length > MAX_SNAPSHOTS || !integer(gapInput, 0, MAX_HANDOFF_GAP_MS)) return invalid('input limits');
  let inputSpans = 0;
  for (const raw of snapshotsInput) {
    const spans = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).spans : null;
    if (Array.isArray(spans)) inputSpans += spans.length;
    if (inputSpans > MAX_TOTAL_SPANS) return invalid('input limits');
  }
  const devices = devicesInput.map(v => { const x = object(v, ['deviceId', 'deviceType']); return parseIdentity(x.deviceId, x.deviceType); });
  const registry = new Map(devices.map(d => [d.deviceId, d]));
  if (registry.size !== devices.length) return invalid('duplicate expected device');
  const latest = new Map<string, ActivitySnapshot>();
  // Highest revision first: stale history cannot change the chosen snapshot.
  for (const s of snapshotsInput.map(parseActivitySnapshot).sort((a, b) => b.revision - a.revision)) {
    const expected = registry.get(s.deviceId);
    if (!expected || expected.deviceType !== s.deviceType || !sameWindow(s.window, w)) return invalid('unexpected device or window');
    const prior = latest.get(s.deviceId);
    latest.set(s.deviceId, prior ? chooseLatest(prior, s) : s);
  }
  const sources: AlignedSnapshot[] = [];
  const coverage: TimelineCoverage[] = devices.map(d => {
    const s = latest.get(d.deviceId);
    if (!s) return { deviceId: d.deviceId, status: 'missing', observedMs: null, certainObservedMs: null };
    const observedMs = duration(bound(s.spans, w, 0, false));
    if (!s.spans.length) return { deviceId: d.deviceId, status: 'no-observations', observedMs: 0, certainObservedMs: 0 };
    if (s.clockUncertaintyMs === null) return { deviceId: d.deviceId, status: 'unaligned', observedMs, certainObservedMs: null };
    sources.push({ ...s, clockUncertaintyMs: s.clockUncertaintyMs });
    return { deviceId: d.deviceId, status: 'aligned', observedMs, certainObservedMs: duration(bound(s.spans, w, s.clockUncertaintyMs, false)) };
  });
  if (!devices.length || sources.length !== devices.length) return { coverage, observed: null };
  const calculate = (upper: boolean) => {
    const rows = sources.map(s => ({ type: s.deviceType, intervals: bound(s.spans.filter(x => x.state === 'active'), w, s.clockUncertaintyMs, upper) }));
    const phone = union(rows.filter(r => r.type === 'phone').flatMap(r => r.intervals));
    const desktop = union(rows.filter(r => r.type === 'desktop').flatMap(r => r.intervals));
    return {
      device: rows.reduce((sum, r) => sum + duration(r.intervals), 0),
      unique: duration(union([...phone, ...desktop])),
      phone: duration(phone),
      desktop: duration(desktop),
      overlap: duration(intersect(phone, desktop)),
    };
  };
  const lower = calculate(false), upper = calculate(true);
  const bounds = (key: keyof typeof lower): TimeBounds => ({ lower: lower[key], upper: upper[key] });
  const hasPhone = sources.some(s => s.deviceType === 'phone'), hasDesktop = sources.some(s => s.deviceType === 'desktop');
  return {
    coverage,
    observed: {
      deviceTimeMs: bounds('device'),
      uniqueActiveTimeMs: bounds('unique'),
      phoneActiveTimeMs: hasPhone ? bounds('phone') : null,
      desktopActiveTimeMs: hasDesktop ? bounds('desktop') : null,
      phoneDesktopOverlapMs: hasPhone && hasDesktop ? bounds('overlap') : null,
      ...handoffs(sources, gapInput),
    },
  };
}

export interface ClockAnchor {
  clockId: string; sentMonoMs: number; receivedMonoMs: number; serverEpochMs: number; serverErrorMs: number | null;
}
export interface ClockPolicy { maxRoundTripMs: number; maxAgeMs: number; maxDriftPpm: number }
export interface AlignedTimestamp { epochMs: number; uncertaintyMs: number }
/** One timestamp sampled during an authenticated round trip, with an explicit
 * server error bound and assumed hardware drift bound. No wall-clock offset,
 * no extrapolation across clock eras, no retrospective timestamp invention.
 * Caller must prove these assumptions and reset the clockId on discontinuity. */
export function alignMonotonicTimestamp(anchor: ClockAnchor, clockId: string, at: number, policy: ClockPolicy): AlignedTimestamp | null {
  const max = Number.MAX_SAFE_INTEGER;
  if (!id(anchor.clockId) || clockId !== anchor.clockId || !integer(anchor.sentMonoMs, 0, max) ||
    !integer(anchor.receivedMonoMs, anchor.sentMonoMs, max) || !integer(at, anchor.receivedMonoMs, max) ||
    !integer(anchor.serverEpochMs, 0, MAX_EPOCH_MS) || !integer(anchor.serverErrorMs, 0, MAX_WINDOW_MS) ||
    !integer(policy.maxRoundTripMs, 0, MAX_WINDOW_MS) || !integer(policy.maxAgeMs, 0, MAX_WINDOW_MS) ||
    !integer(policy.maxDriftPpm, 0, 1_000_000)) return null;
  const rtt = anchor.receivedMonoMs - anchor.sentMonoMs;
  if (rtt > policy.maxRoundTripMs || at - anchor.receivedMonoMs > policy.maxAgeMs) return null;
  const epochMs = anchor.serverEpochMs + (at - anchor.sentMonoMs) - Math.floor(rtt / 2);
  const uncertaintyMs = Math.ceil(rtt / 2) + anchor.serverErrorMs +
    Math.ceil((at - anchor.sentMonoMs + 1) * policy.maxDriftPpm / 1_000_000) + 1;
  return integer(epochMs, 0, MAX_EPOCH_MS) && integer(uncertaintyMs, 0, MAX_WINDOW_MS) ? { epochMs, uncertaintyMs } : null;
}
