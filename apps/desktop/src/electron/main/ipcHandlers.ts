import type { IpcMainInvokeEvent } from 'electron';
import { ipcMain } from 'electron';
import type { SQLiteStore } from './sqliteStore';
import type { ActiveWindowTracker } from './activeWindowTracker';
import type { SyncEngine } from '@cognitrack/sync-engine';
import { fetchSessionByDate, fetchDerivedByDate } from '@cognitrack/api-client';
import { getTodayDateString } from './utils';
import type { AccountLease } from './accounts';
import type { TrayStats } from '../preload/index';
import { createAccountRequests } from './accountRequests';

export interface IpcAccount {
  lease: AccountLease;
  store: SQLiteStore;
  sync: { engine: SyncEngine };
  tracker: ActiveWindowTracker;
  canTrack: () => boolean;
}

const emptyStats = (): TrayStats => ({
  isTracking: false, cognitiveLoadPct: 0, totalSwitches: 0, wmCapacityRemaining: 100,
  syncStatus: { pending: 0, syncing: 0, synced: 0, failed: 0, total: 0 },
});

/** Every data/track request carries the active process-local session token. */
export function registerIpcHandlers(
  match: (token: unknown) => IpcAccount | null,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  refreshTray: () => void,
): void {
  const account = (event: IpcMainInvokeEvent, token: unknown) => trusted(event) ? match(token) : null;

  ipcMain.handle('tracker:status', (event, token) => ({
    isTracking: account(event, token)?.tracker.isRunning() ?? false,
  }));
  ipcMain.handle('tracker:pause', (event, token) => {
    account(event, token)?.tracker.stop();
    refreshTray();
    return { isTracking: false };
  });
  ipcMain.handle('tracker:resume', (event, token) => {
    const owner = account(event, token);
    if (!owner?.canTrack()) return { isTracking: false };
    owner.tracker.start();
    refreshTray();
    return { isTracking: owner.tracker.isRunning() };
  });
  ipcMain.handle('tray:getStats', (event, token) => {
    const owner = account(event, token);
    if (!owner) return emptyStats();
    const metrics = owner.store.getDailyMetrics(getTodayDateString());
    return {
      isTracking: owner.tracker.isRunning(),
      cognitiveLoadPct: metrics?.cognitiveLoadPct ?? 0,
      totalSwitches: metrics?.totalSwitches ?? 0,
      wmCapacityRemaining: metrics?.wmCapacityRemaining ?? 100,
      syncStatus: owner.sync.engine.getQueueStatus(),
    };
  });
  const requests = (event: IpcMainInvokeEvent) => createAccountRequests(
    token => account(event, token), fetchSessionByDate, fetchDerivedByDate,
  );
  ipcMain.handle('sessions:getRange', (event, token, from: string, to: string) => requests(event).range(token, from, to));
  ipcMain.handle('sync:pullDerivedMetrics', (event, token, date?: string) => requests(event).derived(token, date));
  ipcMain.handle('sync:pullMobileData', (event, token, date?: string) => requests(event).mobile(token, date));
}
