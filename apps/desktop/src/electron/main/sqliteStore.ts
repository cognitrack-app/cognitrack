import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import type { AppEvent, Category, DeviceType } from '@cognitrack/shared';
import { getTodayDateString } from './utils';
import { ActivityReplay, type ReplayConfig } from './activityReplay';
import { ActivitySnapshotJournal, type TimelineOwner } from './activitySnapshotJournal';

// ── Types ────────────────────────────────────────────────────────────────────

export interface RawEventInsert {
  timestamp: number;
  appId: string;
  category: Category;
  eventType: 'switch' | 'idle' | 'break' | 'active' | 'idle-span' | 'tab-switch' | 'tab-baseline';
  durationMs: number;
  deviceType: DeviceType;
}

export type DesktopRawEvent = Omit<AppEvent, 'eventType'> & { eventType: RawEventInsert['eventType'] };

interface RawEventRow {
  id: number;
  timestamp: number;
  appId: string;
  category: string;
  eventType: string;
  durationMs: number;
  deviceType: string;
}

export interface DailyMetricsRow {
  date: string;
  cognitiveDebt: number;
  cognitiveLoadPct: number;
  wmCapacityRemaining: number;
  residueAtEOD: number;
  totalSwitches: number;
  totalTimeMs: number | null; // null for pre-capture snapshots
  tabSwitches: number | null; // null when no browser observation was accepted
  hourlyTabSwitches: string | null;
  hourlySwitches: string | null; // JSON array, null for pre-capture snapshots
  totalFocusedTime: number;
  switchVelocityPeak: number;
  peakLoadHour: number;
  hourlyLoad: string;        // JSON array
  categoryBreakdown: string; // JSON object
  synced: 0 | 1;
  updatedAt: number;
}

/**
 * SQLiteStore — crash-safe local storage for CogniTrack desktop agent.
 *
 * Uses better-sqlite3 (synchronous API) with WAL journal mode for
 * power-loss safety. All methods are synchronous.
 *
 * Tables:
 *   app_events    — raw tracking events; 7-day TTL enforced by INSERT trigger
 *   daily_metrics — computed 11-scalar summaries ready for Firestore sync
 */
export class SQLiteStore {
  private db: Database.Database;
  private readonly timelineJournal: ActivitySnapshotJournal | null;

  constructor(dbDir: string, private readonly owner?: TimelineOwner) {
    fs.mkdirSync(dbDir, { recursive: true });

    const dbPath = path.join(dbDir, 'cognitrack.db');
    this.db = new Database(dbPath);

    // WAL mode: writes don't block reads; survives hard power loss
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('synchronous = NORMAL');

    this.init();
    this.timelineJournal = owner ? new ActivitySnapshotJournal(this.db, owner) : null;
  }

  requireLinkOwner(owner: TimelineOwner): void {
    if (owner !== this.owner) throw new Error('Different account lease');
    owner.requireCurrent();
  }

  retireReplay(owner: TimelineOwner, generation: string): void {
    this.requireLinkOwner(owner);
    ActivityReplay.retire(this.db, owner, generation);
  }

  openActivityReplay(config: ReplayConfig, initialize: boolean | 'provision' = false): ActivityReplay {
    if (!this.owner) throw new Error('Replay requires an authenticated account');
    return new ActivityReplay(this.db, this.owner, config, initialize);
  }

  get activityTimeline(): ActivitySnapshotJournal {
    if (!this.timelineJournal) throw new Error('Timeline journal requires an authenticated account');
    return this.timelineJournal;
  }

  private init(): void {
    this.db.exec(`
      -- ── Raw events (local-only, 7-day TTL) ───────────────────────────────────────
      CREATE TABLE IF NOT EXISTS app_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp  INTEGER NOT NULL,
        appId      TEXT    NOT NULL,
        category   TEXT    NOT NULL,
        eventType  TEXT    NOT NULL,
        durationMs INTEGER NOT NULL DEFAULT 0,
        deviceType TEXT    NOT NULL DEFAULT 'desktop'
      );

      CREATE INDEX IF NOT EXISTS idx_events_timestamp
        ON app_events(timestamp);

      -- 7-day TTL: delete events older than 7 days on every insert
      -- TTL_SEVEN_DAYS_MS = 604800000 ms = 7 days (defined in @cognitrack/shared)
      CREATE TRIGGER IF NOT EXISTS ttl_app_events
      AFTER INSERT ON app_events
      BEGIN
        DELETE FROM app_events
        WHERE timestamp < (NEW.timestamp - 604800000);
      END;

      -- ── Daily metrics (synced to Firestore as 11 scalars) ───────────────────
      CREATE TABLE IF NOT EXISTS daily_metrics (
        date                TEXT PRIMARY KEY,  -- YYYY-MM-DD
        cognitiveDebt       REAL NOT NULL DEFAULT 0,
        cognitiveLoadPct    REAL NOT NULL DEFAULT 0,
        wmCapacityRemaining REAL NOT NULL DEFAULT 100,
        residueAtEOD        REAL NOT NULL DEFAULT 0,
        totalSwitches       INTEGER NOT NULL DEFAULT 0,
        totalTimeMs         INTEGER,
        hourlySwitches      TEXT,
        tabSwitches         INTEGER,
        hourlyTabSwitches   TEXT,
        totalFocusedTime    REAL NOT NULL DEFAULT 0,
        switchVelocityPeak  REAL NOT NULL DEFAULT 0,
        peakLoadHour        INTEGER NOT NULL DEFAULT 0,
        hourlyLoad          TEXT NOT NULL DEFAULT '[]',
        categoryBreakdown   TEXT NOT NULL DEFAULT '{}',
        synced              INTEGER NOT NULL DEFAULT 0,
        updatedAt           INTEGER NOT NULL
      );

      -- ── Offline sync queue with upsert schema (ENG-12) ──────────────────────
      -- One row per user per date, PRIMARY KEY (user_id, date).
      -- Status flow: pending → syncing → synced, or failed after max retries.
      -- Exponential backoff: base 1s, max 1hr, max 20 retries.
      -- Does NOT delete on retry exhaustion — retains in 'failed' state for manual recovery.
      CREATE TABLE IF NOT EXISTS sync_queue (
        user_id           TEXT NOT NULL,
        date              TEXT NOT NULL,              -- YYYY-MM-DD
        payload_json      TEXT NOT NULL,              -- JSON DesktopSyncPayload
        status            TEXT NOT NULL DEFAULT 'pending',
        retry_count       INTEGER NOT NULL DEFAULT 0,
        next_retry_at     INTEGER,                  -- Unix ms, null = no retry scheduled
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        PRIMARY KEY (user_id, date)
      );
    `);
    // Dirty days track INSERT order, not event wall time. A cross-midnight
    // observation or clock change can insert an event older than updatedAt.
    // Seed existing profiles once using the previous watermark semantics.
    this.db.transaction(() => {
      const columns = this.db.pragma('table_info(daily_metrics)') as { name: string }[];
      if (!columns.some(column => column.name === 'totalTimeMs')) this.db.exec('ALTER TABLE daily_metrics ADD COLUMN totalTimeMs INTEGER');
      if (!columns.some(column => column.name === 'hourlySwitches')) this.db.exec('ALTER TABLE daily_metrics ADD COLUMN hourlySwitches TEXT');
      if (!columns.some(column => column.name === 'tabSwitches')) this.db.exec('ALTER TABLE daily_metrics ADD COLUMN tabSwitches INTEGER');
      if (!columns.some(column => column.name === 'hourlyTabSwitches')) this.db.exec('ALTER TABLE daily_metrics ADD COLUMN hourlyTabSwitches TEXT');
      const existing = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='capture_dirty_days'`).get();
      this.db.exec(`CREATE TABLE IF NOT EXISTS capture_dirty_days (day TEXT PRIMARY KEY NOT NULL)`);
      if (!existing) {
        this.db.exec(`INSERT OR IGNORE INTO capture_dirty_days(day)
          SELECT strftime('%Y-%m-%d', e.timestamp / 1000, 'unixepoch', 'localtime')
          FROM app_events e
          LEFT JOIN daily_metrics m ON m.date = strftime('%Y-%m-%d', e.timestamp / 1000, 'unixepoch', 'localtime')
          WHERE m.updatedAt IS NULL OR e.timestamp >= m.updatedAt`);
      }
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS capture_mark_dirty AFTER INSERT ON app_events BEGIN
        INSERT OR IGNORE INTO capture_dirty_days(day) VALUES(strftime('%Y-%m-%d', NEW.timestamp / 1000, 'unixepoch', 'localtime'));
      END`);
    })();
  }

  // ── Raw Events ─────────────────────────────────────────────────────────────────────

  insertEvent(event: RawEventInsert): void { this.insertEvents([event]); }

  /** Keep an observation's spans and switch atomic. */
  insertEvents(events: RawEventInsert[]): void {
    if (events.length === 0) return;
    const insert = this.db.prepare(`
      INSERT INTO app_events (timestamp, appId, category, eventType, durationMs, deviceType)
      VALUES (@timestamp, @appId, @category, @eventType, @durationMs, @deviceType)
    `);
    this.db.transaction(() => { for (const event of events) insert.run(event); })();
  }

  getLatestCaptureEnd(): number {
    const row = this.db.prepare(`SELECT MAX(timestamp + durationMs) AS latest FROM app_events
      WHERE eventType IN ('active', 'idle-span', 'tab-switch', 'tab-baseline')`).get() as { latest: number | null };
    return row.latest ?? 0;
  }

  /**
   * Fetch all raw events for a given date (local midnight → next midnight).
   *
   * TIMEZONE FIX: `new Date('YYYY-MM-DD')` parses as UTC midnight, not local
   * midnight. In Copenhagen (UTC+2) that = 02:00 local, so setHours(0,0,0,0)
   * jumps BACK 2 hours, pulling in the previous day's 22:00–00:00 events
   * into the current day's batch — silently inflating morning load readings.
   * localMidnight() builds the Date from integer parts, forcing local time.
   */
  getEventsForDate(date: string): DesktopRawEvent[] {
    const start = localMidnight(date);
    const end   = new Date(start);
    end.setDate(end.getDate() + 1);

    const rows = this.db.prepare(`
      SELECT * FROM app_events
      WHERE timestamp >= ? AND timestamp < ?
      ORDER BY timestamp ASC, id ASC
    `).all(start.getTime(), end.getTime()) as RawEventRow[];

    return rows.map(r => ({
      id:         String(r.id),
      timestamp:  r.timestamp,
      appId:      r.appId,
      category:   r.category   as Category,
      durationMs: r.durationMs,
      eventType:  r.eventType  as DesktopRawEvent['eventType'],
      deviceType: r.deviceType as DeviceType,
    }));
  }

  /** Any date with a raw insertion after the last successful local snapshot. */
  getUnprocessedEventDates(): string[] {
    const rows = this.db.prepare('SELECT day FROM capture_dirty_days ORDER BY day').all() as { day: string }[];
    const hasEvents = this.db.prepare('SELECT 1 FROM app_events WHERE timestamp >= ? AND timestamp < ? LIMIT 1');
    return rows.filter(({ day }) => {
      const start = localMidnight(day), end = new Date(start);
      end.setDate(end.getDate() + 1);
      return Boolean(hasEvents.get(start.getTime(), end.getTime()));
    }).map(({ day }) => day);
  }

  getSwitchCountToday(): number {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const row = this.db.prepare(`
      SELECT COUNT(*) as count FROM app_events
      WHERE timestamp >= ? AND eventType IN ('switch', 'tab-switch')
    `).get(start.getTime()) as { count: number };
    return row.count;
  }

  getHourlySwitchesToday(): number[] {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);

    const rows = this.db.prepare(`
      SELECT
        CAST(strftime('%H', timestamp / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
        COUNT(*) AS switches
      FROM app_events
      WHERE timestamp >= ? AND timestamp < ? AND eventType IN ('switch', 'tab-switch')
      GROUP BY hour
      ORDER BY hour
    `).all(start.getTime(), end.getTime()) as { hour: number; switches: number }[];

    const result = new Array(24).fill(0) as number[];
    for (const row of rows) result[row.hour] = row.switches;
    return result;
  }

  // ── Daily Metrics ───────────────────────────────────────────────────────────────────

  upsertDailyMetrics(metrics: Omit<DailyMetricsRow, 'synced' | 'updatedAt'>): void {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO daily_metrics (
          date, cognitiveDebt, cognitiveLoadPct, wmCapacityRemaining,
          residueAtEOD, totalSwitches, totalTimeMs, hourlySwitches, tabSwitches, hourlyTabSwitches, totalFocusedTime, switchVelocityPeak,
          peakLoadHour, hourlyLoad, categoryBreakdown, synced, updatedAt
        ) VALUES (
          @date, @cognitiveDebt, @cognitiveLoadPct, @wmCapacityRemaining,
          @residueAtEOD, @totalSwitches, @totalTimeMs, @hourlySwitches, @tabSwitches, @hourlyTabSwitches, @totalFocusedTime, @switchVelocityPeak,
          @peakLoadHour, @hourlyLoad, @categoryBreakdown, 0, @updatedAt
        )
        ON CONFLICT(date) DO UPDATE SET
          cognitiveDebt       = excluded.cognitiveDebt,
          cognitiveLoadPct    = excluded.cognitiveLoadPct,
          wmCapacityRemaining = excluded.wmCapacityRemaining,
          residueAtEOD        = excluded.residueAtEOD,
          totalSwitches       = excluded.totalSwitches,
          totalTimeMs         = excluded.totalTimeMs,
          hourlySwitches      = excluded.hourlySwitches,
          tabSwitches         = excluded.tabSwitches,
          hourlyTabSwitches   = excluded.hourlyTabSwitches,
          totalFocusedTime    = excluded.totalFocusedTime,
          switchVelocityPeak  = excluded.switchVelocityPeak,
          peakLoadHour        = excluded.peakLoadHour,
          hourlyLoad          = excluded.hourlyLoad,
          categoryBreakdown   = excluded.categoryBreakdown,
          synced              = 0,
          updatedAt           = excluded.updatedAt
      `).run({ ...metrics, updatedAt: Date.now() });
      this.db.prepare('DELETE FROM capture_dirty_days WHERE day = ?').run(metrics.date);
    })();
  }

  getDailyMetrics(date: string): DailyMetricsRow | null {
    return (this.db.prepare(
      'SELECT * FROM daily_metrics WHERE date = ?'
    ).get(date) as DailyMetricsRow | undefined) ?? null;
  }

  getUnsyncedMetrics(): DailyMetricsRow[] {
    return this.db.prepare(
      `SELECT * FROM daily_metrics WHERE synced = 0 ORDER BY date DESC`
    ).all() as DailyMetricsRow[];
  }

  markSynced(date: string): void {
    this.db.prepare(
      `UPDATE daily_metrics SET synced = 1, updatedAt = ? WHERE date = ?`
    ).run(Date.now(), date);
  }

  getMetricsHistory(days = 7): DailyMetricsRow[] {
    return this.db.prepare(`
      SELECT * FROM daily_metrics
      ORDER BY date DESC
      LIMIT ?
    `).all(days) as DailyMetricsRow[];
  }

  getTodaysSessions(_userId: string): DailyMetricsRow[] {
    const today = getTodayDateString();
    const row = this.getDailyMetrics(today);
    return row ? [row] : [];
  }

  getHourlyBreakdown(_userId: string, date: string): { hour: number; debt: number }[] {
    const row = this.getDailyMetrics(date);
    if (!row) return [];
    const hourly = JSON.parse(row.hourlyLoad) as number[];
    return hourly.map((debt, hour) => ({ hour, debt }));
  }

  getMostUsedApps(_userId: string, date: string): { appId: string; appName: string; duration: number }[] {
    const start = localMidnight(date);
    const end   = new Date(start); end.setDate(end.getDate() + 1);
    const sampled = this.db.prepare(`SELECT 1 FROM app_events WHERE timestamp >= ? AND timestamp < ?
      AND eventType IN ('active', 'idle-span') LIMIT 1`).get(start.getTime(), end.getTime());
    const rows = this.db.prepare(`
      SELECT appId, SUM(durationMs) AS totalMs
      FROM app_events
      WHERE timestamp >= ? AND timestamp < ? AND eventType = ? AND durationMs > 0
      GROUP BY appId
      ORDER BY totalMs DESC
      LIMIT 10
    `).all(start.getTime(), end.getTime(), sampled ? 'active' : 'switch') as { appId: string; totalMs: number }[];
    return rows.map(r => ({
      appId:    r.appId,
      appName:  r.appId.split('.').slice(1).join('.') || r.appId,
      duration: Math.round(r.totalMs / 60000),
    }));
  }

  getSessionsInRange(_userId: string, from: string, to: string): DailyMetricsRow[] {
    return this.db.prepare(
      `SELECT * FROM daily_metrics WHERE date >= ? AND date <= ? ORDER BY date ASC`
    ).all(from, to) as DailyMetricsRow[];
  }

  getById(date: string): DailyMetricsRow | null {
    return this.getDailyMetrics(date);
  }

  close(): void {
    this.db.close();
  }
}

// ── Module-level helpers ───────────────────────────────────────────────────────────────────

/**
 * Parses a 'YYYY-MM-DD' string as LOCAL midnight (00:00:00.000 local time).
 *
 * The ECMA spec states date-only ISO strings are parsed as UTC, not local.
 * On a UTC+2 machine (Copenhagen): new Date('2026-05-06') = 02:00 local,
 * then setHours(0) pulls it BACK 2 hours — correct but only by coincidence.
 * For UTC-5 machines it would give 19:00 the PREVIOUS day, causing the
 * start of the query window to fall on the wrong calendar day.
 *
 * Using explicit integer parts forces the JS Date constructor to use
 * local time, eliminating the UTC→local ambiguity entirely.
 */
function localMidnight(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0); // month is 0-indexed
}
