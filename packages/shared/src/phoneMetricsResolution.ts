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

import type { SessionDocument, StoredPhoneSyncPayload } from './types';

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
 * Resolve the authoritative phone metrics for a session document.
 * Returns undefined when the session carries no phone data at all.
 */
export function resolvePhoneMetrics(
  session: SessionDocument | undefined | null,
): StoredPhoneSyncPayload | undefined {
  if (!session || typeof session !== 'object') return undefined;

  const candidates: AnyPhonePayload[] = [];

  // Legacy mirror first (tie-break preference, see header comment).
  if (isPayloadObject(session.phoneMetrics)) {
    candidates.push(session.phoneMetrics as AnyPhonePayload);
  }

  const byDevice = (session as { phoneMetricsByDevice?: unknown })
    .phoneMetricsByDevice;
  if (byDevice && typeof byDevice === 'object' && !Array.isArray(byDevice)) {
    for (const entry of Object.values(byDevice as Record<string, unknown>)) {
      if (isPayloadObject(entry)) candidates.push(entry as AnyPhonePayload);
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
  };
}
