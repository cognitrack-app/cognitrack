import { readFileSync } from 'fs';
import { join } from 'path';
import { parseLiveTransitions } from '../src';

const { android, desktop, badEvents } = JSON.parse(readFileSync(join(__dirname, 'fixtures/live-transitions-v1.json'), 'utf8'));

test('receipt order allows overlapping observations and equal delivery times', () => {
  for (const data of [android, desktop, { ...desktop, source: 'windows' }]) {
    expect(parseLiveTransitions(data)).toEqual(data);
  }
  expect(parseLiveTransitions(android).events[0]).not.toBe(android.events[0]);
});

test('rejects private fields, clock errors, gaps, reordering and incompatible sources', () => {
  for (const patch of badEvents) {
    const events = android.events.slice();
    events[1] = { ...events[1], ...patch };
    expect(() => parseLiveTransitions({ ...android, events })).toThrow();
  }
  for (const patch of [{ account: 'private' }, { version: 2 }, { source: 'ios' }, { source: 'windows' },
    { streamId: 'private' }, { events: new Array(257) }, { events: new Array(2) }]) {
    expect(() => parseLiveTransitions({ ...android, ...patch })).toThrow();
  }
});
