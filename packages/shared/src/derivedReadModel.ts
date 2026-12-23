/** Versioned, minimal desktop projection. Unknown/missing data is null, not zero. */
export interface DerivedTrayMetrics {
  date: string;
  formulaVersion: '4b.1';
  sourceReceivedAt: string | null;
  observedSources: number;
  loadPct: number | null;
  switches: number | null;
  wmCapacityPct: number | null;
  phoneHours: number | null;
  desktopDeviceHours: number | null;
  deviceHours: number | null;
  phoneSwitches: number | null;
  desktopSwitches: number | null;
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, max = Infinity): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null;
const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

export function parseDerivedTrayMetrics(value: unknown, date: string): DerivedTrayMetrics | null {
  if (!record(value) || value.date !== date || value.formula_version !== '4b.1' ||
      !record(value.source_coverage)) return null;
  const c = value.source_coverage;
  const observedSources = count(c.observed_source_count);
  if (observedSources === null) return null;
  const strain = num(value.working_memory_strain_pct, 100);
  const ts = value.source_received_at;
  return {
    date, formulaVersion: '4b.1', observedSources,
    sourceReceivedAt: typeof ts === 'string' && Number.isFinite(Date.parse(ts)) ? ts : null,
    loadPct: observedSources ? num(value.cognitive_debt_score_pct, 100) : null,
    switches: observedSources ? count(value.context_switches_count_today) : null,
    wmCapacityPct: observedSources && strain !== null ? 100 - strain : null,
    phoneHours: observedSources ? num(c.phone_active_hours, 25) : null,
    desktopDeviceHours: observedSources ? num(c.desktop_active_device_hours) : null,
    deviceHours: observedSources ? num(c.observed_device_hours) : null,
    phoneSwitches: observedSources ? count(c.phone_switches) : null,
    desktopSwitches: observedSources ? count(c.desktop_switches) : null,
  };
}
