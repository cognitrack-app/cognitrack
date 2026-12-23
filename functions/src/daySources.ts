/**
 * Canonical daily aggregation of source snapshots (not previously merged fields).
 * Hourly buckets are local wall-clock labels, not absolute timestamps. Only
 * combine matching, valid IANA zones; do not pretend to align different zones
 * or reconstruct DST/overlap information from the 24-bin legacy format.
 */
import { calculateCombinedLoad, calculateWeightedOverlap, withResolvedPhoneMetrics } from '@cognitrack/shared';
import type { SessionDocument, StoredDesktopSyncPayload, AgentPayload, BreakEvent, UserConfig } from '@cognitrack/shared';

const zeros = () => Array<number>(24).fill(0);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const pct = (v: unknown): v is number => finite(v) && v <= 100;
const count = (v: unknown): v is number => finite(v) && Number.isSafeInteger(v);
const keys = ['productive', 'tools', 'social', 'entertainment', 'passiveWaste'] as const;

function validDesktop(d: StoredDesktopSyncPayload | undefined, id: string, date: string): d is StoredDesktopSyncPayload {
  return !!d && d.deviceId === id && d.date === date &&
    (d.platform === 'darwin' || d.platform === 'win32') &&
    Array.isArray(d.hourlyLoad) && d.hourlyLoad.length === 24 && d.hourlyLoad.every(pct) &&
    pct(d.cognitiveLoadPct) && pct(d.wmCapacityRemaining) &&
    finite(d.cognitiveDebt) && finite(d.residueAtEOD) && d.residueAtEOD <= 1 &&
    count(d.totalSwitches) && finite(d.switchVelocityPeak) &&
    finite(d.totalFocusedTime) && d.totalFocusedTime <= 25 &&
    !!d.categoryBreakdown && keys.every(k => pct(d.categoryBreakdown[k]));
}

function zoneOf(zone: unknown): string | null {
  if (typeof zone !== 'string' || !zone) return null;
  try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; }
  catch { return null; }
}

function validHourlyCounts(p: AgentPayload): boolean {
  return count(p.totalSwitches) && Array.isArray(p.hourlySwitches) &&
    p.hourlySwitches.length === 24 && p.hourlySwitches.every(count) &&
    p.hourlySwitches.reduce((sum, n) => sum + n, 0) === p.totalSwitches;
}

export function summarizeDay(raw: SessionDocument) {
  const resolved = withResolvedPhoneMetrics(raw);
  const p = resolved.phoneMetrics;
  // Historical sources are tolerated, but invalid leaves never enter a sum.
  const entries = Object.entries(resolved.desktopSessions ?? {});
  const desktops = entries.filter(([id, d]) => validDesktop(d, id, raw.date)).map(([, d]) => d);
  const invalidDesktopIds = entries.filter(([id, d]) => !validDesktop(d, id, raw.date)).map(([id]) => id);
  const session: SessionDocument = {
    ...resolved, desktopSessions: Object.fromEntries(desktops.map(d => [d.deviceId, d])),
  };
  const sources = [...(p ? [p] : []), ...desktops];
  const zones = sources.map(d => zoneOf(d.timezone));
  const hourlyZone = zones.length > 0 && zones[0] && zones.every(zone => zone === zones[0]) ? zones[0] : null;
  const totalFocusedHours = desktops.reduce((sum, d) => sum + d.totalFocusedTime, 0);
  const weight = (d: StoredDesktopSyncPayload) => totalFocusedHours > 0
    ? d.totalFocusedTime / totalFocusedHours : 1 / desktops.length;
  const desktopLoad = Math.round(desktops.reduce((sum, d) => sum + d.cognitiveLoadPct * weight(d), 0));
  const desktopHourly = Array.from({ length: 24 }, (_, i) =>
    Math.round(desktops.reduce((sum, d) => sum + d.hourlyLoad[i]! * weight(d), 0)));
  const phoneHourly = p?.hourlyLoad ?? zeros();
  const combinedLoad = p && desktops.length
    ? calculateCombinedLoad(p.cognitiveLoadPct, desktopLoad)
    : p?.cognitiveLoadPct ?? desktopLoad;
  const overlap = hourlyZone && p && desktops.length
    ? calculateWeightedOverlap(phoneHourly, desktopHourly) : null;
  const hourlyLoad = !hourlyZone ? [] : overlap?.combinedHourlyLoad ?? (p ? phoneHourly : desktopHourly);
  const hourlySwitches = hourlyZone && sources.every(validHourlyCounts)
    ? Array.from({ length: 24 }, (_, i) => sources.reduce((sum, s) => sum + s.hourlySwitches[i]!, 0))
    : [];
  const phoneSwitches = p?.totalSwitches ?? 0;
  const desktopSwitches = desktops.reduce((sum, d) => sum + d.totalSwitches, 0);
  const peakVelocity = Math.max(0, ...sources.map(s => s.switchVelocityPeak));
  const phoneFocusMin = p ? p.totalScreenTime * 60 * p.categoryBreakdown.productive / 100 : 0;
  const desktopTimeKnown = desktops.length > 0 && desktops.every(d => finite(d.totalTimeMs) && d.totalTimeMs <= 25 * 3600000);
  const desktopActiveHours = desktopTimeKnown
    ? desktops.reduce((sum, d) => sum + d.totalTimeMs / 3600000, 0) : null;
  const phoneActiveHours = p?.totalScreenTime ?? null;
  const phoneTimeKnown = phoneActiveHours !== null;
  return {
    session, p, desktops, sources, invalidDesktopIds, hourlyZone,
    combinedLoad, hourlyLoad, hourlySwitches, phoneHourly, desktopHourly,
    highLoadOverlapHours: overlap?.phoneHighLoadOverlapHours ?? 0,
    phoneSwitches, desktopSwitches, peakVelocity,
    focusMinutes: Math.round(phoneFocusMin + totalFocusedHours * 60),
    phoneActiveHours, desktopActiveHours,
    observedDeviceHours: phoneTimeKnown || desktopTimeKnown
      ? (phoneActiveHours ?? 0) + (desktopActiveHours ?? 0) : null,
    residue: Math.max(0, ...sources.map(s => Math.min(1, s.residueAtEOD))),
    wmCapacity: Math.min(100, ...sources.map(s => s.wmCapacityRemaining)),
    // Preserve the established model's desktop debt weighting.
    debtPoints: Math.round((p?.cognitiveDebt ?? 0) + desktops.reduce((sum, d) => sum + d.cognitiveDebt, 0) * 0.45),
  };
}

/** Union of recorded qualifying break intervals, not a physiological recovery
 * measurement. No fallback from unobserved wall-clock time; inferred sleep
 * in historic payloads does not count as a verified break. */
export function recordedBreakMinutes(breaks: BreakEvent[]): number {
  const intervals = breaks.filter(b => b.efficiency_pct >= 40 && b.activity_type !== 'SLEEP')
    .map(b => [Date.parse(b.start_time), Date.parse(b.end_time)] as const)
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  let sum = 0, end = -Infinity;
  for (const [s, e] of intervals) {
    sum += Math.max(0, e - Math.max(s, end));
    end = Math.max(end, e);
  }
  return Math.round(sum / 60_000);
}

export function previousDate(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** Legacy calibration estimates switches per high-load hour, not per
 * measured active hour. Keep the model but never invent eight active hours
 * or include malformed/missing hour data. A coverage-aware baseline is
 * a subsequent model change. */
export function calibratedThresholds(days: ReturnType<typeof summarizeDay>[]): Partial<UserConfig> | null {
  const eligible = days.filter(s => s.hourlySwitches.length === 24 && s.hourlyLoad.some(v => v > 10));
  if (eligible.length < 7) return null;
  const rates = eligible.map(s =>
    (s.phoneSwitches + s.desktopSwitches) / s.hourlyLoad.filter(v => v > 10).length)
    .sort((a, b) => a - b);
  const trim = Math.floor(rates.length * 0.15);
  const trimmed = rates.slice(trim, rates.length - trim);
  const baseline = Math.round(trimmed.reduce((sum, n) => sum + n, 0) / trimmed.length);
  const loads = eligible.map(s => s.combinedLoad).sort((a, b) => a - b);
  return {
    switch_baseline: Math.max(20, baseline),
    switch_critical_threshold: Math.min(120, Math.max(40, baseline * 2)),
    cognitive_debt_critical_threshold: Math.max(50, Math.min(90, Math.round(loads[Math.floor(loads.length * 0.75)]!))),
  };
}
