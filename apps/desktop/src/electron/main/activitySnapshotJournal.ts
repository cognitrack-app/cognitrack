import type Database from 'better-sqlite3';
import { applyActivitySnapshot, parseActivitySnapshot, type ActivitySnapshot } from '@cognitrack/shared';

export interface TimelineOwner {
  readonly uid?: string;
  readonly deviceId: string;
  requireCurrent(): void;
}

const DAY_MS = 86_400_000;
const MAX_EPOCH_MS = 253402300799999;
const MAX_PENDING_PAGE = 8;

interface Row {
  window_start_ms: number;
  revision: number;
  payload_json: string;
  acknowledged: number;
}

function windowStart(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value % DAY_MS !== 0 || value + DAY_MS > MAX_EPOCH_MS) {
    throw new Error('Expected canonical UTC day');
  }
}

/** Local producer journal, not a transport or a peer-snapshot store.
 * One row atomically represents both the latest snapshot and its pending state.
 * Only the authenticated installation may access this account-owned database.
 */
export class ActivitySnapshotJournal {
  constructor(private readonly db: Database.Database, private readonly owner: TimelineOwner) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS activity_snapshots (
        window_start_ms INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL CHECK(revision > 0),
        payload_json TEXT NOT NULL,
        acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0, 1))
      )
    `);
  }

  private validate(value: unknown): ActivitySnapshot {
    const s = parseActivitySnapshot(value);
    windowStart(s.window.startMs);
    if (s.window.endMs !== s.window.startMs + DAY_MS) throw new Error('Expected canonical UTC day');
    if (s.deviceId !== this.owner.deviceId || s.deviceType !== 'desktop') throw new Error('Snapshot belongs to another installation');
    return s;
  }

  private decode(row: Row): ActivitySnapshot {
    const s = this.validate(JSON.parse(row.payload_json));
    if (s.revision !== row.revision || s.window.startMs !== row.window_start_ms) throw new Error('Corrupt timeline journal row');
    return s;
  }

  private row(start: number): Row | undefined {
    return this.db.prepare('SELECT * FROM activity_snapshots WHERE window_start_ms = ?').get(start) as Row | undefined;
  }

  get(start: number): ActivitySnapshot | null {
    this.owner.requireCurrent();
    windowStart(start);
    const row = this.row(start);
    return row ? this.decode(row) : null;
  }

  /** Caller submits a complete replacement with its expected next revision.
   * Check and commit in one write transaction. Same-revision equivalent retry
   * leaves acknowledgement untouched; stale or skipped revisions fail closed.
   */
  commit(value: unknown): ActivitySnapshot {
    this.owner.requireCurrent();
    const next = this.validate(value);
    return this.db.transaction(() => {
      this.owner.requireCurrent();
      const row = this.row(next.window.startMs);
      const previous = row ? this.decode(row) : null;
      if (previous?.revision === next.revision) {
        return applyActivitySnapshot(previous, next);
      }
      if (next.revision !== (row?.revision ?? 0) + 1) throw new Error('Timeline revision conflict');
      this.db.prepare(`
        INSERT INTO activity_snapshots (window_start_ms, revision, payload_json, acknowledged)
        VALUES (?, ?, ?, 0)
        ON CONFLICT(window_start_ms) DO UPDATE SET
          revision=excluded.revision, payload_json=excluded.payload_json, acknowledged=0
      `).run(next.window.startMs, next.revision, JSON.stringify(next));
      return next;
    }).immediate();
  }

  pending(limit = 4): ActivitySnapshot[] {
    this.owner.requireCurrent();
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PENDING_PAGE) throw new Error('Invalid timeline page size');
    const rows = this.db.prepare(`
      SELECT * FROM activity_snapshots WHERE acknowledged=0 ORDER BY window_start_ms LIMIT ?
    `).all(limit) as Row[];
    return rows.map(row => this.decode(row));
  }

  /** Future transport must call only after authenticated delivery. No network
   * route is connected to this journal. A delayed ack cannot clear a new row.
   */
  acknowledge(start: number, revision: number): boolean {
    this.owner.requireCurrent();
    windowStart(start);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid timeline revision');
    return this.db.prepare(`
      UPDATE activity_snapshots SET acknowledged=1
      WHERE window_start_ms=? AND revision=? AND acknowledged=0
    `).run(start, revision).changes === 1;
  }
}
