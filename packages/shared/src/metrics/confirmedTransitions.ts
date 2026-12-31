import { parseActivitySnapshot, type ActivitySnapshot } from './activityTimeline';
import type { ClockEraTracker } from './clockProvenance';
import { qualifyObservations, type PlatformSource, type QualificationInput } from './observationQualification';

interface ConfirmedRunInput extends Omit<QualificationInput, 'anchor' | 'observations'> {
  era: ClockEraTracker;
  source: Exclude<PlatformSource, 'ios'>;
  clockId: string;
  endpointErrorMs: number;
  /** Trusted adapter only. Check the current grant and continuous coverage
   * for this installation and clock era, or return null. No polling/history. */
  read: (deviceId: string, source: PlatformSource, clockId: string) => unknown;
}

/** One baseline, every confirmed state change, then an explicit coverage end.
 * Each transition supplies ONE boundary shared by adjacent states. This is
 * intentionally separate from independent intervals and preview receipts. */
export function qualifyConfirmedRun(input: ConfirmedRunInput): ActivitySnapshot | null {
  const { device, window, revision, era, source, clockId, peerClock, endpointErrorMs, policy } = input;
  const anchor = era.currentAnchor;
  if (!anchor || !['macos', 'windows', 'android'].includes(source) ||
      (source === 'android') !== (device.deviceType === 'phone') ||
      (!peerClock && clockId !== era.currentClockId) ||
      !Number.isSafeInteger(endpointErrorMs) || endpointErrorMs < 1 || endpointErrorMs > 60_000) return null;
  const edges = input.read(device.deviceId, source, clockId);
  if (!Array.isArray(edges) || edges.length < 2 || edges.length > 50_001 || anchor !== era.currentAnchor) return null;
  const observations = [];
  let previous: { state: 'active' | 'inactive'; monoMs: number } | null = null;
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (!edge || typeof edge !== 'object' || Array.isArray(edge) || Object.keys(edge).length !== 3 ||
        !['sequence', 'state', 'monoMs'].every(k => Object.prototype.hasOwnProperty.call(edge, k))) return null;
    const { state, sequence, monoMs } = edge;
    if (sequence !== i + 1 || !Number.isSafeInteger(monoMs) || monoMs < 0 ||
        (i === edges.length - 1 ? state !== 'closed' : state !== 'active' && state !== 'inactive')) return null;
    if (previous) {
      if (state === previous.state || monoMs <= previous.monoMs) return null;
      observations.push({ source, clockId, evidenceQuality: 'monotonic-bracketed',
        kind: previous.state === 'active' ? 'foreground-active' : 'confirmed-inactive',
        monoStartMs: previous.monoMs, monoEndMs: monoMs, captureLatencyMs: endpointErrorMs,
        samplingUncertaintyMs: 0, extraRoundingMs: 0, reason: null });
    }
    if (state !== 'closed') previous = { state, monoMs };
  }
  const { snapshot, diagnostics } = qualifyObservations({ device, window, revision, anchor, policy, peerClock, observations });
  const now = era.snapshot().lastMonoMs;
  if (now === null || (!peerClock && edges[edges.length - 1].monoMs > now) ||
      !['valid', 'recalibrate-soon'].includes(era.calibrationStatus(now, policy).status)) return null;

  if (!snapshot || anchor !== era.currentAnchor || diagnostics.boundaryClipped ||
      snapshot.spans.length !== observations.length || snapshot.clockUncertaintyMs === null) return null;
  // Projection can move a shared boundary differently as calibration ages.
  // Never stitch a gap, deduplicate a lost edge, or guess order within error.
  const u = snapshot.clockUncertaintyMs;
  for (let i = 0; i < snapshot.spans.length; i++) {
    const span = snapshot.spans[i]!;
    if (span.state !== edges[i].state || span.endMs - span.startMs <= 2 * u ||
        (i > 0 && snapshot.spans[i - 1]!.endMs !== span.startMs)) return null;
  }
  // The canonical v1 solver requires a coherent stream. Only the run above
  // can supply it here. No existing snapshot is accepted as input.
  return parseActivitySnapshot({ version: 1, ...device, window, revision, clockUncertaintyMs: u, spans: snapshot.spans });
}
