/**
 * phoneMetricsResolution.ts
 *
 * Single source of truth for reading "the" phone metrics of a session
 * document (Phase 3D.5).
 *
 * History: both Android and iOS wrote their daily summary into the single
 * `phoneMetrics` field, so with two phones on one account the last writer
 * overwrote the other device's data. Mobile clients now write per-device
 * entries into `phoneMetricsByDevice.{installationId}` while STILL mirroring
 * into the legacy `phoneMetrics` field during the migration window.
 *
 * Resolution rule (migration-safe, no double counting):
 *   1. Collect candidates: the legacy `phoneMetrics` mirror first, then every
 *      entry of `phoneMetricsByDevice`.
 *   2. The candidate with the newest valid `lastUpdated` (ISO-8601) wins.
 *   3. Ties keep the LEGACY mirror — deliberate: logProtocolSession injects
 *      protocol break events into `phoneMetrics.break_events`, and current
 *      mobile clients write identical content to both fields, so preferring
 *      legacy on ties preserves protocol breaks and is otherwise a no-op.
 *   4. Exactly one payload is returned per session — legacy and new records
 *      are never summed or merged, so nothing can be double-counted.
 */

import type { BreakEvent, SessionDocument, StoredPhoneSyncPayload } from './types';

type AnyPhonePayload = StoredPhoneSyncPayload | Record<string, unknown>;

function payloadTimestamp(p: AnyPhonePayload | undefined | null): number {
  if (!p || typeof p !== 'object') return 0;
  const raw = (p as { lastUpdated?: unknown }).lastUpdated;
  if (typeof raw !== 'string' || raw.trim().length === 0) return 0;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? 0 : t;
}

function isPayloadObject(v: unknown): v is AnyPhonePayload {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Structural validation (Phase 3D review hardening).
 *
 * A bare `{ lastUpdated: '2099-…' }` object is a Map and parses as a
 * timestamp — without validation it would outbid every valid device entry
 * and starve the merge pipeline. Candidates must carry the fields the
 * downstream merge/derivations actually require; anything malformed is
 * ignored (the session then falls back to the next-best valid candidate,
 * or to undefined).
 */
function finiteNonNegative(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isValidPhonePayload(v: unknown, date: string, key?: string): v is StoredPhoneSyncPayload {
  if (!isPayloadObject(v)) return false;
  const p = v as Record<string, unknown>;
  if (typeof p.date !== 'string' || p.date !== date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const day = Date.parse(date);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) return false;
  if (typeof p.deviceId !== 'string' || !p.deviceId.trim()) return false;
  if (key !== undefined && key !== p.deviceId.replace(/[./[\]]/g, '_')) return false;
  if (p.platform !== 'android' && p.platform !== 'ios') return false;
  if (!Array.isArray(p.hourlyLoad) || p.hourlyLoad.length !== 24 ||
      !p.hourlyLoad.every(n => finiteNonNegative(n) && n <= 100)) return false;
  const required = ['cognitiveDebt', 'cognitiveLoadPct', 'wmCapacityRemaining',
    'residueAtEOD', 'totalSwitches', 'totalPickups', 'totalScreenTime',
    'switchVelocityPeak', 'peakLoadHour'];
  if (!required.every(field => finiteNonNegative(p[field]))) return false;
  if ((p.cognitiveLoadPct as number) > 100 || (p.wmCapacityRemaining as number) > 100 ||
      !Number.isSafeInteger(p.totalSwitches) || !Number.isSafeInteger(p.totalPickups) ||
      (p.totalScreenTime as number) > 25 || (p.residueAtEOD as number) > 1 ||
      !Number.isInteger(p.peakLoadHour) || (p.peakLoadHour as number) > 23) return false;
  if (!isPayloadObject(p.categoryBreakdown)) return false;
  const categories = p.categoryBreakdown as Record<string, unknown>;
  if (!['productive', 'tools', 'entertainment', 'social', 'passiveWaste'].every(c =>
    finiteNonNegative(categories[c]) && (categories[c] as number) <= 100)) return false;
  // Older agents omit these two additive Phase 3C fields.
  if (p.totalTimeMs !== undefined && !finiteNonNegative(p.totalTimeMs)) return false;
  if (p.hourlySwitches !== undefined && (!Array.isArray(p.hourlySwitches) ||
      p.hourlySwitches.length !== 24 || !p.hourlySwitches.every(finiteNonNegative))) return false;
  return true;
}

/** Recover independently stored and legacy STRUCTURED events without
 * mistaking a break-only document for measured phone activity. */
export function resolveProtocolBreakEvents(session: SessionDocument, previous?: SessionDocument): BreakEvent[] {
  const sources: unknown[] = [session, previous].flatMap(s => s ? [
    s.protocolBreakEvents,
    s.phoneMetrics?.break_events,
    ...Object.values(s.phoneMetricsByDevice ?? {}).map(v => v?.break_events),
  ] : []);
  return uniqueBreakEvents(sources.flatMap(value =>
    Array.isArray(value) ? value.filter(b => b?.activity_type === 'STRUCTURED') : []));
}

function uniqueBreakEvents(values: unknown[]): BreakEvent[] {
  const events = new Map<string, BreakEvent>();
  for (const value of values) {
    if (!isPayloadObject(value)) continue;
    const b = value as unknown as BreakEvent;
    if (typeof b.start_time !== 'string' || typeof b.end_time !== 'string' ||
        !Number.isFinite(Date.parse(b.start_time)) || !Number.isFinite(Date.parse(b.end_time)) ||
        Date.parse(b.end_time) < Date.parse(b.start_time) ||
        !['STRUCTURED', 'UNSTRUCTURED', 'NEURAL_BREATHWORK', 'SLEEP', 'IDLE'].includes(b.activity_type) ||
        ![b.duration_minutes, b.debt_before, b.debt_after, b.pts_recovered, b.efficiency_pct]
          .every(n => typeof n === 'number' && Number.isFinite(n)) || b.duration_minutes < 0) continue;
    const key = JSON.stringify([Date.parse(b.start_time), Date.parse(b.end_time), b.activity_type]);
    // Durable protocol data is first; mirrors of the same event are not counted twice.
    if (!events.has(key)) events.set(key, b);
  }
  return [...events.values()].sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
}

/** The normalized session's measured breaks plus independent protocol events. */
export function resolveSessionBreakEvents(session: SessionDocument): BreakEvent[] {
  const phone = session.phoneMetrics?.break_events;
  return uniqueBreakEvents([
    ...resolveProtocolBreakEvents(session),
    ...(Array.isArray(phone) ? phone : []),
    ...Object.values(session.desktopSessions ?? {}).flatMap(d =>
      Array.isArray(d?.break_events) ? d.break_events : []),
  ]);
}

/**
 * Resolve the authoritative phone metrics for a session document.
 * Returns undefined when the session carries no phone data at all.
 */
export function resolvePhoneMetrics(
  session: SessionDocument | undefined | null,
): StoredPhoneSyncPayload | undefined {
  if (!session || typeof session !== 'object') return undefined;

  const candidates: AnyPhonePayload[] = [];

  // Legacy mirror first (tie-break preference, see header comment).
  if (isValidPhonePayload(session.phoneMetrics, session.date)) {
    candidates.push(session.phoneMetrics as AnyPhonePayload);
  }

  const byDevice = (session as { phoneMetricsByDevice?: unknown })
    .phoneMetricsByDevice;
  if (byDevice && typeof byDevice === 'object' && !Array.isArray(byDevice)) {
    for (const [key, entry] of Object.entries(byDevice as Record<string, unknown>)) {
      if (isValidPhonePayload(entry, session.date, key)) candidates.push(entry as AnyPhonePayload);
    }
  }

  if (candidates.length === 0) return undefined;

  let best = candidates[0]!;
  let bestTs = payloadTimestamp(best);
  for (let i = 1; i < candidates.length; i++) {
    const ts = payloadTimestamp(candidates[i]);
    if (ts > bestTs) {
      best = candidates[i]!;
      bestTs = ts;
    }
  }

  return best as StoredPhoneSyncPayload;
}

/**
 * Return a shallow copy of a session with `phoneMetrics` replaced by the
 * resolved authoritative payload. Downstream readers (derivations, rollups,
 * calibration) can keep consuming the well-known `phoneMetrics` field
 * without knowing about the per-device schema. Other fields — including
 * `phoneMetricsByDevice` — pass through untouched.
 */
export function withResolvedPhoneMetrics<S extends SessionDocument>(
  session: S,
): S {
  return {
    ...session,
    phoneMetrics: resolvePhoneMetrics(session),
    protocolBreakEvents: resolveProtocolBreakEvents(session),
  };
}
