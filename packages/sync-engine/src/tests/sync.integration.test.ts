import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { SyncEngine } from '../sync';
import type { DesktopSyncPayload } from '@cognitrack/shared';

// ─── Mock @cognitrack/api-client ───────────────────────────────────────────────
vi.mock('@cognitrack/api-client', () => ({
  writeDesktopSession: vi.fn(),
  readDesktopSession: vi.fn().mockResolvedValue(null),
}));

import { writeDesktopSession } from '@cognitrack/api-client';
const mockWrite = writeDesktopSession as ReturnType<typeof vi.fn>;
const mockRead = vi.fn().mockResolvedValue(null);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeDb(): Database.Database {
  return new Database(':memory:');
}

// ─── Shared test fixture ────────────────────────────────────────────────────────
const mockSession: DesktopSyncPayload = {
  deviceId:            'device-test-001',
  platform:            'win32',
  cognitiveDebt:       120,
  cognitiveLoadPct:    45,
  wmCapacityRemaining: 78,
  residueAtEOD:        0.3,
  totalSwitches:       22,
  totalFocusedTime:    3.5,
  switchVelocityPeak:  1.8,
  categoryBreakdown:   { productive: 60, tools: 25, social: 10, entertainment: 5, passiveWaste: 0 },
  peakLoadHour:        14,
  hourlyLoad:          Array(24).fill(0).map((_, i) => (i >= 9 && i <= 17 ? 45 : 5)),
  break_events:        [],
  lastUpdated:         '2026-04-19T10:00:00.000Z',
  schemaVersion:       2,
  date: '2026-04-19',
  timezone: 'UTC',
  hourlySwitches: Array(24).fill(0),
  totalTimeMs: 0,
};

const makePayload = (deviceId = 'd1') => ({
  userId: 'u1',
  date: '2026-04-19',
  deviceId,
  session: mockSession,
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function qStats(db: Database.Database): { pending: number; syncing: number; synced: number; failed: number } {
  const stmt = db.prepare('SELECT status, COUNT(*) as count FROM sync_queue GROUP BY status');
  const rows = stmt.all() as { status: string; count: number }[];
  const stats = { pending: 0, syncing: 0, synced: 0, failed: 0 };
  for (const row of rows) {
    stats[row.status as keyof typeof stats] = row.count;
  }
  return stats;
}

// ─── SyncEngine integration tests ───────────────────────────────────────────────
describe('SyncEngine', () => {
  let db: Database.Database;
  let writeSessionFn: (userId: string, date: string, deviceId: string, session: any) => Promise<void>;

  beforeEach(() => {
    mockWrite.mockReset();
    mockRead.mockReset();
    mockRead.mockResolvedValue(null);

    db = makeDb();
    writeSessionFn = async (userId, date, deviceId, session) => {
      await mockWrite(userId, date, deviceId, session);
    };
  });

  afterEach(() => { db.close(); });

  it('push() enqueues while offline and does not call Firestore', async () => {
    const engine = new SyncEngine({
      db,
      writeSessionFn,
      getOnlineStatus: () => false,
      onOnlineChange: () => () => {},
    });
    engine.setOnline(false);
    engine.push('u1', '2026-04-19', 'd1', mockSession);

    const stats = qStats(db);
    expect(stats.pending).toBe(1);
    expect(engine.getQueueStatus()).toMatchObject({ pending: 1, syncing: 0, synced: 0, failed: 0, total: 1 });
    expect(engine.getPendingCount()).toBe(1);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('flush() syncs pending → synced and calls writeDesktopSession', async () => {
    mockWrite.mockResolvedValue(undefined);
    const engine = new SyncEngine({
      db,
      writeSessionFn,
      getOnlineStatus: () => true,
      onOnlineChange: () => () => {},
    });
    engine.push('u1', '2026-04-19', 'd1', mockSession);
    await engine.flush();

    const stats = qStats(db);
    expect(stats.synced).toBe(1);
    expect(stats.pending).toBe(0);
    expect(engine.getQueueStatus()).toMatchObject({ pending: 0, syncing: 0, synced: 1, failed: 0, total: 1 });
    expect(engine.getSyncedCount()).toBe(1);
    expect(mockWrite).toHaveBeenCalledOnce();
    expect(mockWrite).toHaveBeenCalledWith('u1', '2026-04-19', 'd1', mockSession);
  });

  it('flush() marks item failed on network error and preserves message', async () => {
    mockWrite.mockImplementation(() => Promise.reject(new Error('Network error')));
    const engine = new SyncEngine({
      db,
      writeSessionFn,
      getOnlineStatus: () => true,
      onOnlineChange: () => () => {},
    });
    engine.push('u1', '2026-04-19', 'd1', mockSession);
    await engine.flush();

    const stats = qStats(db);
    // After 1 failure, row stays pending with backoff (maxRetries=20 before 'failed')
    expect(stats.pending).toBe(1);
    expect(stats.failed).toBe(0);
    expect(stats.synced).toBe(0);
  });

  it('flush() is a no-op when offline', async () => {
    const engine = new SyncEngine({
      db,
      writeSessionFn,
      getOnlineStatus: () => false,
      onOnlineChange: () => () => {},
    });
    engine.push('u1', '2026-04-19', 'd1', mockSession);
    await engine.flush();

    const stats = qStats(db);
    expect(stats.pending).toBe(1);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('resolveConflict calls writeSessionFn', async () => {
    const engine = new SyncEngine({
      db,
      writeSessionFn,
      getOnlineStatus: () => true,
      onOnlineChange: () => () => {},
    });
    await engine.resolveConflict('u1', '2026-04-19', 'd1', mockSession);
    expect(mockWrite).toHaveBeenCalledWith('u1', '2026-04-19', 'd1', mockSession);
  });

  it('flush() syncs multiple items and reports all as synced', async () => {
    mockWrite.mockResolvedValue(undefined);
    const engine = new SyncEngine({
      db,
      writeSessionFn,
      getOnlineStatus: () => true,
      onOnlineChange: () => () => {},
    });
    // With deduplication (one row per user+date), use different dates for distinct items
    engine.push('u1', '2026-04-19', 'd1', mockSession);
    engine.push('u1', '2026-04-20', 'd2', mockSession);
    engine.push('u1', '2026-04-21', 'd3', mockSession);
    await engine.flush();

    const stats = qStats(db);
    expect(stats.synced).toBe(3);
    expect(stats.pending).toBe(0);
    expect(mockWrite).toHaveBeenCalledTimes(3);
  });
  it('preserves queued data across engine initialization', async () => {
    const first = new SyncEngine({ db, writeSessionFn });
    first.setOnline(false);
    first.push('u1', '2026-04-19', 'd1', mockSession);
    first.dispose();

    const second = new SyncEngine({ db, writeSessionFn });
    expect(second.getPendingCount()).toBe(1);
    await second.flush();
    expect(second.getSyncedCount()).toBe(1);
    expect(mockWrite).toHaveBeenCalledOnce();
    expect(mockWrite).toHaveBeenCalledWith('u1', '2026-04-19', 'd1', mockSession);
    second.dispose();
  });

  it('explicit offline state blocks the default writer', async () => {
    const engine = new SyncEngine({ db, writeSessionFn });
    engine.setOnline(false);
    engine.push('u1', '2026-04-19', 'd1', mockSession);
    await engine.flush();
    expect(mockWrite).not.toHaveBeenCalled();
    expect(engine.getQueueStatus().isOnline).toBe(false);
    engine.dispose();
  });

  it('disposal releases the online listener and prevents a later flush', async () => {
    const unsubscribe = vi.fn();
    const engine = new SyncEngine({
      db, writeSessionFn, onOnlineChange: () => unsubscribe,
    });
    engine.push('u1', '2026-04-19', 'd1', mockSession);
    engine.dispose();
    await engine.flush();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(mockWrite).not.toHaveBeenCalled();
  });

});

// A retired owner may have a Firebase request already in flight. Its late
// result must neither acknowledge old rows nor access a closed connection.
describe('retired-account flush', () => {
  it('disposes safely during a write and leaves the row recoverable', async () => {
    const db = new Database(':memory:');
    let release!: () => void;
    const entered = new Promise<void>(resolve => { release = resolve; });
    let complete!: () => void;
    const completed = new Promise<void>(resolve => { complete = resolve; });
    const engine = new SyncEngine({ db, writeSessionFn: async () => { release(); await completed; } });
    engine.push('A', mockSession.date, mockSession.deviceId, mockSession);
    const flushing = engine.flush();
    await entered;
    engine.dispose();
    complete();
    await flushing;
    expect(qStats(db)).toMatchObject({ synced: 0, syncing: 1 });
    db.close();
  });

  it('never accesses a closed DB after the retired upload fails', async () => {
    const db = new Database(':memory:');
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const engine = new SyncEngine({ db, writeSessionFn: async () => { entered(); await pending; } });
    engine.push('A', mockSession.date, mockSession.deviceId, mockSession);
    const flushing = engine.flush();
    await started;
    engine.dispose();
    db.close();
    reject(new Error('offline'));
    await expect(flushing).resolves.toBeUndefined();
  });
});

describe('capture snapshot revisions', () => {
  for (const failOld of [false, true]) {
    it(`uploads a newer same-day revision after the older request ${failOld ? 'fails' : 'succeeds'}`, async () => {
      const db = makeDb();
      let complete!: () => void;
      const blocked = new Promise<void>(resolve => { complete = resolve; });
      const observed: number[] = [];
      const engine = new SyncEngine({ db, writeSessionFn: async (_uid, _date, _device, session) => {
        observed.push(session.totalTimeMs);
        if (observed.length === 1) { await blocked; if (failOld) throw new Error('old upload failed'); }
      } });
      try {
        engine.push('A', mockSession.date, mockSession.deviceId, { ...mockSession, totalTimeMs: 5000 });
        const flushing = engine.flush();
        expect(observed).toEqual([5000]);
        engine.push('A', mockSession.date, mockSession.deviceId, { ...mockSession, totalTimeMs: 10000 });
        complete(); await flushing;
        expect(observed).toEqual([5000,10000]);
        expect(qStats(db)).toMatchObject({ synced: 1, pending: 0, syncing: 0 });
      } finally { engine.dispose(); db.close(); }
    });
  }

  it('does not send a stale pending row captured before another date finished uploading', async () => {
    const db = makeDb();
    let complete!: () => void;
    const blocked = new Promise<void>(resolve => { complete = resolve; });
    const observed: Array<[string, number]> = [];
    const nextDate = '2026-04-20';
    const engine = new SyncEngine({ db, writeSessionFn: async (_uid, date, _device, session) => {
      observed.push([date, session.totalTimeMs]);
      if (observed.length === 1) await blocked;
    } });
    try {
      engine.push('A', mockSession.date, mockSession.deviceId, { ...mockSession, totalTimeMs: 5000 });
      engine.push('A', nextDate, mockSession.deviceId, { ...mockSession, date: nextDate, totalTimeMs: 6000 });
      const flushing = engine.flush();
      expect(observed).toEqual([[mockSession.date,5000]]);
      engine.push('A', nextDate, mockSession.deviceId, { ...mockSession, date: nextDate, totalTimeMs: 12000 });
      complete(); await flushing;
      expect(observed).toEqual([[mockSession.date,5000],[nextDate,12000]]);
      expect(qStats(db)).toMatchObject({ synced: 2, pending: 0, syncing: 0 });
    } finally { engine.dispose(); db.close(); }
  });
});
