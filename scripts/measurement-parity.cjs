// Companion to cognitrack-mobile/tool/measurement_parity_test.dart. Emit one
// input and its complete report per line, using only synthetic data.
const { measureActivityTimeline, localDayWindow } = require('../packages/shared/dist');
const timeline = require('../packages/shared/__tests__/fixtures/activity-timeline-v1.json');
const integrity = require('../packages/shared/__tests__/fixtures/measurement-integrity-v1.json');

function emit({ window, devices, snapshots, maxHandoffGapMs }) {
  const report = measureActivityTimeline(window, devices, snapshots, maxHandoffGapMs);
  console.log(JSON.stringify({ window, devices, snapshots, maxHandoffGapMs, report }));
}

for (const row of timeline.cases) emit(row);
for (const { date, zone } of integrity.days) {
  console.log(JSON.stringify({ date, zone, window: localDayWindow(date, zone) }));
}

// Exhaust all 3^6 assignments of unknown, active and inactive to three
// consecutive cells on each device, with exact and uncertain endpoints.
const window = { startMs: 0, endMs: 12 };
const devices = [{ deviceId: 'desk', deviceType: 'desktop' }, { deviceId: 'phone', deviceType: 'phone' }];
for (let pattern = 0; pattern < 3 ** 6; pattern++) {
  const sources = devices.map((device, index) => {
    const spans = [];
    for (let cell = 0; cell < 3; cell++) {
      const digit = Math.floor(pattern / 3 ** (index * 3 + cell)) % 3;
      if (digit) spans.push({ startMs: cell * 4, endMs: (cell + 1) * 4, state: digit === 1 ? 'active' : 'inactive' });
    }
    return { ...device, revision: 1, window, spans };
  });
  for (const version of [1, 2]) {
    for (const clockUncertaintyMs of [0, 1]) {
      const snapshots = sources.map(s => ({ ...s, version, clockUncertaintyMs }));
      emit({ window, devices, snapshots, maxHandoffGapMs: 4 });
    }
  }
}
