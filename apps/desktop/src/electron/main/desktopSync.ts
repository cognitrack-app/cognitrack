import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { SyncEngine, type SyncEngineOptions } from '@cognitrack/sync-engine';

type ConnectionOptions = Omit<SyncEngineOptions, 'db'>;

/** Own the queue connection at the existing on-disk path. */
export function openDesktopSync(databaseDirectory: string, options: ConnectionOptions) {
  fs.mkdirSync(databaseDirectory, { recursive: true });
  const db = new Database(path.join(databaseDirectory, 'sync-queue.db'));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    const engine = new SyncEngine({ ...options, db });
    let closed = false;
    return {
      engine,
      close() {
        if (closed) return;
        closed = true;
        engine.dispose();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
