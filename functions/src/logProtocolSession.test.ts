import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldValue } from 'firebase-admin/firestore';
import { logProtocolSession } from './logProtocolSession';

const fake = vi.hoisted(() => ({ writes: [] as { path: string; data: any; atomic: boolean }[], commits: 0 }));
vi.mock('firebase-admin/firestore', async importOriginal => {
  const actual = await importOriginal<typeof import('firebase-admin/firestore')>();
  const ref = (path: string): any => ({
    path, id: path.split('/').pop(),
    collection: (segment: string) => ref(path + '/' + segment),
    doc: (id = 'protocol-auto-id') => ref(path + '/' + id),
    set: async (data: any) => { fake.writes.push({ path, data, atomic: false }); },
  });
  return { ...actual, getFirestore: () => ({
    collection: (name: string) => ref(name),
    batch: () => ({
      set: (r: { path: string }, data: any) => { fake.writes.push({ path: r.path, data, atomic: true }); },
      commit: async () => { fake.commits++; },
    }),
  }) };
});

const day = '2026-04-24';
const request = {
  auth: { uid: 'user-A' },
  data: { protocol_id: 'p1', protocol_name: 'Breathing', status: 'COMPLETED',
    duration_completed_sec: 300, debt_before: 20, date: day, device_id: 'phone-A' },
};
afterEach(() => {
  fake.writes.length = 0;
  fake.commits = 0;
  vi.useRealTimers();
});

describe('logProtocolSession durable storage', () => {
  it('atomically records the completed protocol without mutating either agent snapshot', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(day + 'T08:05:00Z'));
    await logProtocolSession.run(request as never);
    expect(fake.commits).toBe(1);
    expect(fake.writes.map(w => w.path)).toEqual([
      'users/user-A/protocol_sessions/protocol-auto-id', 'users/user-A/sessions/' + day,
    ]);
    const update = fake.writes[1]!;
    expect(update.atomic).toBe(true);
    expect(update.data.phoneMetrics).toBeUndefined();
    expect(update.data.phoneMetricsByDevice).toBeUndefined();
    expect(update.data.date).toBe(day);
    expect(update.data.protocolBreakEvents.isEqual(FieldValue.arrayUnion({
      start_time: day + 'T08:00:00.000Z', end_time: day + 'T08:05:00.000Z',
      activity_type: 'STRUCTURED', duration_minutes: 5, debt_before: 20,
      debt_after: 10, pts_recovered: 10, efficiency_pct: 50,
    }))).toBe(true);
  });

  it('does not store malformed duration values', async () => {
    await expect(logProtocolSession.run({
      ...request, data: { ...request.data, duration_completed_sec: -60 },
    } as never)).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(fake.writes).toEqual([]);
  });
});
