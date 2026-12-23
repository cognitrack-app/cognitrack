/* Generate a deterministic synthetic contract fixture from the real Cloud Function.
 * Run after pnpm build:functions. No Firebase credentials or services required. */
const { computeDerivedDayMetrics } = require('../functions/lib/derivations');
const { defaultConfig } = require('../functions/lib/merge');
const date = '2026-12-23';
const receipt = date + 'T09:05:00.000Z';
const bins = n => Array.from({ length: 24 }, (_, i) => i === 9 ? n : 0);
const source = (date, deviceId, platform, n, load) => ({
  date, deviceId, platform, schemaVersion: 2, cognitiveModelVersion: '4c.1', timezone: 'Europe/Copenhagen',
  lastUpdated: date + 'T09:00:00Z', hourlySwitches: bins(n), hourlyLoad: bins(load),
  totalSwitches: n, totalTimeMs: 3600000, cognitiveLoadPct: load, cognitiveDebt: 20,
  wmCapacityRemaining: 80, residueAtEOD: 0.1, switchVelocityPeak: n / 5,
  peakLoadHour: 9, break_events: [],
  categoryBreakdown: { productive: 40, tools: 10, entertainment: 20, social: 20, passiveWaste: 10 },
  ...(platform === 'android' ? { totalScreenTime: 1, totalPickups: 1 } : { totalFocusedTime: 1, tabSwitches: 2, hourlyTabSwitches: bins(2) }),
});
const day = (date, phoneLoad, desktopLoad) => ({
  date, phoneMetricsByDevice: { 'phone-A': source(date, 'phone-A', 'android', 3, phoneLoad) },
  desktopSessions: { 'mac-A': source(date, 'mac-A', 'darwin', 10, desktopLoad) },
});
const config = defaultConfig('synthetic-user');
const previous = [day('2026-12-21', 0, 0), day('2026-12-01', 30, 50)];
const result = computeDerivedDayMetrics(day(date, 40, 80), previous, config, receipt);
// computed_at documents runtime; normalize it for byte-reproducible test fixture.
result.computed_at = receipt;
process.stdout.write(JSON.stringify(result, null, 2) + '\n');
