import { contextBridge, ipcRenderer } from 'electron';

import type { DerivedTrayMetrics } from '@cognitrack/shared';
import type { AuthRequest, AuthSnapshot } from '../main/accounts';

/** Typed bridge; only the trusted main frame can use account-scoped handlers. */
export interface TrayStats {
  isTracking:          boolean;
  cognitiveLoadPct:    number;
  totalSwitches:       number;
  wmCapacityRemaining: number;
  syncStatus: {
    pending: number;
    syncing: number;
    synced:  number;
    failed:  number;
    total:   number;
  };
}

/**
 * Shape of the phoneMetrics field from Firestore.
 * Mirrors PhoneSyncPayload from @cognitrack/shared — typed loosely here
 * so the preload doesn’t need a direct dependency on the shared package at
 * runtime (it runs in a sandboxed context with contextIsolation: true).
 */
export interface MobileData {
  cognitiveLoadPct?:    number;
  totalScreenTimeMin?:  number;
  appSwitches?:         number;
  wmCapacityRemaining?: number;
  lastUpdated?:         string;
  [key: string]: unknown;
}

export interface ElectronAPI {
  getStats: (token?: string) => Promise<TrayStats>;
  pauseTracking: (token: string) => Promise<{ isTracking: boolean }>;
  resumeTracking: (token?: string) => Promise<{ isTracking: boolean }>;
  onStatsUpdate: (cb: (token: string, stats: TrayStats) => void) => () => void;
  getAuthState: () => Promise<AuthSnapshot>;
  onAuthState: (cb: (state: AuthSnapshot) => void) => () => void;
  signIn: (request: AuthRequest) => Promise<boolean>;
  signOut: () => Promise<void>;
  syncMobileData: (token?: string, date?: string) => Promise<MobileData | null>;
  getDerivedMetrics: (token?: string, date?: string) => Promise<DerivedTrayMetrics | null>;
}

contextBridge.exposeInMainWorld('electronAPI', {
  getStats: (token?: string) => ipcRenderer.invoke('tray:getStats', token),
  pauseTracking: (token: string) => ipcRenderer.invoke('tracker:pause', token),
  resumeTracking: (token?: string) => ipcRenderer.invoke('tracker:resume', token),
  onStatsUpdate: (cb: (token: string, stats: TrayStats) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, token: string, stats: TrayStats) => cb(token, stats);
    ipcRenderer.on('tray:statsUpdate', handler);
    return () => ipcRenderer.removeListener('tray:statsUpdate', handler);
  },
  getAuthState: () => ipcRenderer.invoke('auth:snapshot'),
  onAuthState: (cb: (state: AuthSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: AuthSnapshot) => cb(state);
    ipcRenderer.on('auth:changed', handler);
    return () => ipcRenderer.removeListener('auth:changed', handler);
  },
  signIn: (request: AuthRequest) => ipcRenderer.invoke('auth:signIn', request),
  signOut: () => ipcRenderer.invoke('auth:signOut'),
  getDerivedMetrics: (token?: string, date?: string) => ipcRenderer.invoke('sync:pullDerivedMetrics', token, date),
  syncMobileData: (token?: string, date?: string) => ipcRenderer.invoke('sync:pullMobileData', token, date),
} satisfies ElectronAPI);
