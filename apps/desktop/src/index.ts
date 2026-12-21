// Load the build-generated settings BEFORE any Firebase-dependent imports.
import './electron/main/loadFirebaseConfig';
import path from 'path';
import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, net, dialog } from 'electron';
import { registerIpcHandlers } from './electron/main/ipcHandlers';
import { SQLiteStore } from './electron/main/sqliteStore';
import { ActiveWindowTracker } from './electron/main/activeWindowTracker';
import { waitForAuth, getTodayDateString } from './electron/main/utils';
import { getDeviceId } from './electron/main/deviceId';
import { processBatch } from './electron/main/batchProcessor';
import type { SyncEngine } from '@cognitrack/sync-engine';
import { openDesktopSync } from './electron/main/desktopSync';
import { registerDevice, onAuthChange, getCurrentUser, writeDesktopSession } from '@cognitrack/api-client';
import { ensureAccessibilityPermission } from './electron/main/macPermissions';
import {
  ADAPTIVE_SYNC_MIN_INTERVAL_MS,
  ADAPTIVE_SYNC_MAX_INTERVAL_MS,
  ADAPTIVE_SYNC_LOAD_DELTA_THRESHOLD_PCT,
  ADAPTIVE_SYNC_VELOCITY_DELTA_THRESHOLD,
  ADAPTIVE_SYNC_JITTER_MS,
} from '@cognitrack/shared';
import { HeartbeatSync } from '@cognitrack/sync-engine';

// ── Module-level singletons (set once in whenReady) ─────────────────────────────

let store:      SQLiteStore;
let syncEngine: SyncEngine;
let syncConnection: ReturnType<typeof openDesktopSync> | undefined;
let trackingPermitted = false;
let shutdownInProgress = false;
let tracker:    ActiveWindowTracker;
let mainWindow: BrowserWindow | null = null;
let tray:       Tray | null = null;
let userId:     string;
let deviceId:   string;

function hasAuthenticatedOwner(): boolean {
  return Boolean(userId && getCurrentUser()?.uid === userId);
}

function canTrack(): boolean {
  return !shutdownInProgress && trackingPermitted && hasAuthenticatedOwner();
}

// ── Single-instance lock ───────────────────────────────────────────────────────────
//
// Multiple instances fight for the SQLite WAL lock and corrupt the database.
// requestSingleInstanceLock() must be called BEFORE app.whenReady().

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.error('[startup] Another instance is already running. Exiting.');
  app.quit();
}

// ── App lifecycle ──────────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  if (!gotTheLock) return;

  // 1. Auto-launch on login
  // FIX: openAsHidden is macOS-only. On Windows, pass --hidden as a launch arg
  // and guard it in step 14. electron-builder's auto-launcher handles this arg.
  if (app.isPackaged) {
    app.setLoginItemSettings({
      openAtLogin: true,
      args:        ['--hidden'],
      name:        'CogniTrack',
    });
  }

  // 1b. macOS: hide Dock icon — CogniTrack is a tray-only agent.
  // app.dock is undefined on Windows so the optional chain is safe.
  if (process.platform === 'darwin') {
    app.dock?.hide();
  }

  // 2. SQLite — must be first; tracker writes events immediately
  store = new SQLiteStore();

  // 3. Keep the existing queue database and provide the typed write adapter.
  // Authentication handoff is a separate module. A renderer-provided UID
  // alone cannot authorize database writes.
  syncConnection = openDesktopSync(path.join(app.getPath('userData'), 'db'), {
    getOnlineStatus: () => hasAuthenticatedOwner() && net.isOnline(),
    writeSessionFn: async (uid, date, id, payload) => {
      if (!hasAuthenticatedOwner() || uid !== userId) {
        throw new Error('[sync] No matching authenticated owner');
      }
      await writeDesktopSession(uid, date, id, payload);
    },
  });
  syncEngine = syncConnection.engine;

  // 4. Active window tracker (no start yet — needs auth + permission first)
  tracker = new ActiveWindowTracker(store);

  // 5. Tray popover window (hidden by default)
  //    280px: fits TrayPopover (stats + mobile section + footer) without scrollbar.
  //    320px was needed for the sign-in form; TrayPopover is shorter.
  mainWindow = createPopoverWindow();

  // 6. System tray
  tray = createTray();

  // 7. IPC handlers
  // FIX: pass refreshTray callback so pause/resume handlers can update the
  // tray context menu label immediately (without waiting for the next batch).
  // FIX: pass getUserId getter so sync:pullMobileData reads the post-auth UID
  // (registerIpcHandlers is called before sign-in completes).
  registerIpcHandlers(
    store,
    tracker,
    syncEngine,
    () => tray?.setContextMenu(buildTrayMenu()),
    () => hasAuthenticatedOwner() ? userId : '',
    canTrack,
  );

  // 8. Load the renderer
  if (app.isPackaged || process.argv.includes('--local-renderer')) {
    mainWindow.loadFile(path.join(__dirname, '../dist-renderer/index.html')).catch(console.error);
  } else {
    mainWindow.loadURL('http://127.0.0.1:5173').catch(console.error);
  }

  // Stop collection if the authenticated main-process account changes.
  onAuthChange(user => {
    if (userId && user?.uid !== userId) {
      trackingPermitted = false;
      tracker.stop();
      syncEngine.setOnline(false);
    }
  });

  // 10. Wait for Firebase auth before doing anything network-related.
  //     waitForAuth() resolves immediately if a cached token exists (< 1 s).
  //     If not, show the popover and wait for the renderer to signal sign-in.
  try {
    userId = await waitForAuth();
  } catch (err) {
    console.warn('[startup] Not authenticated, showing popover:', err);
    showPopover();

    // FIX: Retry loop — waitForAuthFromRenderer() uses ipcMain.on (not .once)
    // so renderer reloads can re-signal. On failure, reload the renderer and
    // wait again instead of crashing or hanging.
    let authSuccess = false;
    while (!authSuccess) {
      try {
        userId = await waitForAuthFromRenderer();
        authSuccess = true;
      } catch (authErr) {
        console.error('[startup] Auth from renderer failed, reloading:', authErr);
        mainWindow?.reload();
      }
    }
  }

  if (!hasAuthenticatedOwner()) {
    // Module 2 will complete the authenticated renderer/main handoff.
    // The local shell can open, but tracking and cloud writes remain disabled.
    console.warn('[startup] Main process is not authenticated for the renderer account; tracking paused');
    return;
  }

  // 11. Register/update this device in Firestore
  deviceId = getDeviceId();
  await registerDevice(
    userId, deviceId, process.platform as 'win32' | 'darwin', 'CogniTrack Desktop', app.getVersion(),
  ).catch(err => console.warn('[startup] Device registration failed (non-fatal):', err));

  // 12. Mark sync engine online and flush any queued items
  syncEngine.setOnline(true);

  // 13. Check macOS Accessibility permission before starting tracker.
  //     active-win requires this to read the frontmost app name.
  //     Returns true immediately on Windows/Linux (permission not needed).
  //     If denied on macOS, shows a branded dialog and returns false.
  const hasPermission = await ensureAccessibilityPermission();
  trackingPermitted = hasPermission;
  if (canTrack()) {
    tracker.start();
    // Refresh tray menu now that tracker is running — buildTrayMenu() was
    // called during createTray() before tracker.start(), so the initial label
    // incorrectly showed "○ Tracking Paused" on every cold launch.
    tray?.setContextMenu(buildTrayMenu());
  } else {
    console.warn('[startup] Accessibility permission not granted — tracker not started');
  }

  // 14. Hourly batch: compute cognitive metrics and sync to Firestore
  scheduleAdaptiveBatch();

  // Network availability is checked through net.isOnline() on each
  // scheduled batch. Electron 30's net module has no online/offline events.
  // 15b. Heartbeat sync for idle devices (ENG-16): sends lastSeen update every 6 hours
  HeartbeatSync.create({
    deviceId,
    platform: process.platform as 'win32' | 'darwin',
    appVersion: app.getVersion(),
    updateDeviceLastSeen: async () => {
      if (!hasAuthenticatedOwner()) return { success: false };
      await registerDevice(
        userId, deviceId, process.platform as 'win32' | 'darwin', 'CogniTrack Desktop', app.getVersion(),
      );
      return { success: true };
    },
  });

  // 16. If launched with --hidden (OS startup item), ensure popover stays closed
  if (process.argv.includes('--hidden')) {
    mainWindow?.hide();
  }

  console.log('[startup] CogniTrack ready');
}).catch(error => {
  console.error('[startup] Failed:', error);
  dialog.showErrorBox('CogniTrack startup failed', error instanceof Error ? error.message : String(error));
  tracker?.stop();
  syncConnection?.close();
  store?.close();
  app.exit(1);
});

// ── Shutdown ─────────────────────────────────────────────────────────────────────────────

// Flush final batch and clean up before quitting.
//
// FIX: Electron does NOT await async before-quit handlers — the process would
// exit immediately after the handler function returns, before any awaited work
// runs. The final batch (the most important one) was silently skipped on every
// quit. Fix: e.preventDefault() blocks the OS quit, we run cleanup in an IIFE,
// then call app.exit(0) which bypasses before-quit to avoid re-emission.
app.on('before-quit', (event) => {
  event.preventDefault();
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  tracker?.stop();
  void (async () => {
    // A disconnected cloud writer must not keep the application alive forever.
    // If the deadline expires, leave SQLite's WAL and queue for startup recovery.
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (store && syncEngine && hasAuthenticatedOwner() && deviceId) {
        await Promise.race([
          processBatch(store, syncEngine, userId, deviceId, mainWindow, tracker),
          new Promise<void>(resolve => {
            timer = setTimeout(() => { timedOut = true; resolve(); }, 5_000);
          }),
        ]);
      }
    } catch (error) {
      console.error('[shutdown] Final batch failed:', error);
    } finally {
      if (timer) clearTimeout(timer);
      if (!timedOut && !syncEngine?.getQueueStatus().isSyncing) {
        syncConnection?.close();
      }
      store?.close();
      app.exit(0);
    }
  })();
});

// Keep running in tray when all windows are closed
app.on('window-all-closed', () => {
  // Do nothing — prevents Electron's default app.quit() on window close
});

// ── Popover window factory ───────────────────────────────────────────────────────────

function createPopoverWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width:          260,
    height:         280,
    frame:          false,
    resizable:      false,
    skipTaskbar:    true,
    alwaysOnTop:    true,
    show:           false,
    transparent:    true,
    hasShadow:      true,
    webPreferences: {
      preload:          path.join(__dirname, 'electron/preload/index.js'),
      contextIsolation: true,
      nodeIntegration:  false,
      sandbox:          false, // sandbox:true breaks CommonJS preload on Electron 30
    },
  });

  // Click-away dismissal
  win.on('blur', () => win.hide());

  // Never truly close — just hide
  win.on('close', (e) => {
    e.preventDefault();
    win.hide();
  });

  // FIX: Allow Firebase signInWithPopup to open a popup window.
  // Electron v30+ denies all window.open() calls by default (no handler = deny).
  // Firebase Auth SDK uses window.open() to launch the Google OAuth consent page.
  // Without this handler the popup is silently blocked and Google sign-in hangs.
  // Allow only Firebase/Google auth URLs; all other links go to system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const isAuthUrl =
      url.startsWith('https://accounts.google.com') ||
      url.includes('.firebaseapp.com/__/auth')     ||
      url.startsWith('https://apis.google.com');

    if (isAuthUrl) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width:       500,
          height:      620,
          resizable:   false,
          alwaysOnTop: true,
        },
      };
    }

    shell.openExternal(url).catch(console.error);
    return { action: 'deny' };
  });

  return win;
}

// ── Show popover anchored to tray icon ─────────────────────────────────────────────

function showPopover(): void {
  if (!mainWindow || !tray) return;

  const trayBounds = tray.getBounds();
  const winBounds  = mainWindow.getBounds();

  const x = Math.round(trayBounds.x + trayBounds.width / 2 - winBounds.width / 2);

  // FIX: macOS menu bar is at the TOP of the screen — the popover must open
  // BELOW the tray icon. The original code always placed it ABOVE, which put
  // the window off-screen on macOS. Windows taskbar is at the BOTTOM —
  // popover goes ABOVE.
  const y = process.platform === 'darwin'
    ? Math.round(trayBounds.y + trayBounds.height + 4)   // macOS: below icon
    : Math.round(trayBounds.y - winBounds.height  - 4);  // Windows: above icon

  mainWindow.setPosition(x, y);
  mainWindow.show();
  mainWindow.focus();
}

// ── System tray ───────────────────────────────────────────────────────────────────────

function createTray(): Tray {
  // The monorepo ships tray-icon.png on both platforms.
  const iconName  = 'tray-icon.png';
  const iconPath  = app.isPackaged
    ? path.join(process.resourcesPath, 'assets', iconName)
    : path.join(__dirname, '../assets', iconName);

  const icon = nativeImage.createFromPath(iconPath);
  const t    = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);

  t.setToolTip('CogniTrack — Cognitive Load Tracker');

  t.on('click', () => {
    if (mainWindow?.isVisible()) {
      mainWindow.hide();
    } else {
      showPopover();
    }
  });

  t.setContextMenu(buildTrayMenu());
  return t;
}

function buildTrayMenu(): Menu {
  const isTracking = tracker?.isRunning() ?? false;
  return Menu.buildFromTemplate([
    {
      label:   isTracking ? '● Tracking Active' : '○ Tracking Paused',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: isTracking ? 'Pause Tracking' : 'Resume Tracking',
      enabled: isTracking || canTrack(),
      click: () => {
        if (tracker?.isRunning()) {
          tracker.stop();
        } else if (canTrack()) {
          tracker?.start();
        }
        tray?.setContextMenu(buildTrayMenu());
      },
    },
    { type: 'separator' },
    {
      label: 'Quit CogniTrack',
      click: () => {
        mainWindow?.destroy();
        mainWindow = null;
        app.quit();
      },
    },
  ]);
}

// ── Adaptive Batch Scheduler ─────────────────────────────────────────────────────────────
// Runs cognitive batch with dynamic interval:
// - Min interval: 15 min (prevents battery drain on laptops)
// - Max interval: 60 min (ensures data freshness for cross-device merge)
// - Triggers immediate sync if:
//   * Cognitive load delta > 15% since last sync
//   * Switch velocity peak delta > 2.0 switches/min since last sync
// - Day rollover: always processes previous day at midnight boundary

function scheduleAdaptiveBatch(): void {
  // Track last processed date for day rollover detection
  let lastProcessedDate = getTodayDateString();

  // Track last synced metrics for adaptive triggering
  let lastSyncedLoadPct = 0;
  let lastSyncedVelocityPeak = 0;
  let lastSyncedAt = Date.now();

  // Track current timer handle for dynamic rescheduling
  let currentTimer: NodeJS.Timeout | null = null;

  const scheduleNext = (intervalMs: number): void => {
    if (currentTimer) clearTimeout(currentTimer);
    const jitter = Math.floor(Math.random() * ADAPTIVE_SYNC_JITTER_MS);
    currentTimer = setTimeout(runBatch, intervalMs + jitter);
  };

  const shouldTriggerImmediateSync = (currentLoadPct: number, currentVelocityPeak: number): boolean => {
    const loadDelta = Math.abs(currentLoadPct - lastSyncedLoadPct);
    const velocityDelta = Math.abs(currentVelocityPeak - lastSyncedVelocityPeak);
    return loadDelta >= ADAPTIVE_SYNC_LOAD_DELTA_THRESHOLD_PCT ||
           velocityDelta >= ADAPTIVE_SYNC_VELOCITY_DELTA_THRESHOLD;
  };

  const runBatch = async (): Promise<void> => {
    if (!hasAuthenticatedOwner() || shutdownInProgress) return;
    const currentDate = getTodayDateString();

    // DAY ROLLOVER: If date changed, process previous day first
    if (currentDate !== lastProcessedDate) {
      console.log(`[batch] Day rollover: ${lastProcessedDate} → ${currentDate}`);
      await processBatch(store, syncEngine, userId, deviceId, mainWindow, tracker, lastProcessedDate)
        .catch(console.error);
      lastProcessedDate = currentDate;
    }

    // Process current day's batch
    const result = await processBatch(store, syncEngine, userId, deviceId, mainWindow, tracker)
      .catch(console.error);

    // Update tray menu
    tray?.setContextMenu(buildTrayMenu());

    // If batch returned metrics (non-empty day), check adaptive triggers
    // processBatch doesn't return metrics directly, so we read from local store
    try {
      const metrics = store.getDailyMetrics(currentDate);
      if (metrics && metrics.cognitiveLoadPct > 0) {
        const loadDelta = Math.abs(metrics.cognitiveLoadPct - lastSyncedLoadPct);
        const velocityDelta = Math.abs(metrics.switchVelocityPeak - lastSyncedVelocityPeak);

        const triggered = loadDelta >= ADAPTIVE_SYNC_LOAD_DELTA_THRESHOLD_PCT ||
                          velocityDelta >= ADAPTIVE_SYNC_VELOCITY_DELTA_THRESHOLD;

        if (triggered) {
          console.log(
            `[adaptive-sync] Triggered: loadDelta=${loadDelta.toFixed(1)}% ` +
            `(threshold=${ADAPTIVE_SYNC_LOAD_DELTA_THRESHOLD_PCT}%), ` +
            `velocityDelta=${velocityDelta.toFixed(2)}/min ` +
            `(threshold=${ADAPTIVE_SYNC_VELOCITY_DELTA_THRESHOLD})`
          );
          // Sync immediately by scheduling next run at min interval
          lastSyncedLoadPct = metrics.cognitiveLoadPct;
          lastSyncedVelocityPeak = metrics.switchVelocityPeak;
          lastSyncedAt = Date.now();
          scheduleNext(ADAPTIVE_SYNC_MIN_INTERVAL_MS);
          return;
        }
      }
    } catch (_) {
      // Metrics not available yet, use time-based scheduling
    }

    // Time-based scheduling: interval scales with time since last sync
    const timeSinceSync = Date.now() - lastSyncedAt;
    let nextInterval: number;

    if (timeSinceSync < ADAPTIVE_SYNC_MIN_INTERVAL_MS) {
      nextInterval = ADAPTIVE_SYNC_MIN_INTERVAL_MS;
    } else if (timeSinceSync > ADAPTIVE_SYNC_MAX_INTERVAL_MS) {
      nextInterval = ADAPTIVE_SYNC_MAX_INTERVAL_MS;
    } else {
      // Linear interpolation between min and max based on time since sync
      // As time passes, interval grows toward max
      const ratio = timeSinceSync / ADAPTIVE_SYNC_MAX_INTERVAL_MS;
      nextInterval = Math.round(
        ADAPTIVE_SYNC_MIN_INTERVAL_MS + (ADAPTIVE_SYNC_MAX_INTERVAL_MS - ADAPTIVE_SYNC_MIN_INTERVAL_MS) * ratio
      );
    }

    scheduleNext(nextInterval);
  };

  // Initial run on startup
  runBatch().catch(console.error);
}

// ── Helper: wait for sign-in signal from renderer ──────────────────────────────────────

/**
 * Resolves with the Firebase UID when the renderer emits 'auth:signedIn'.
 *
 * FIX (CRIT-5): Uses ipcMain.on (not .once) so renderer reloads can re-signal.
 * With ipcMain.once, if the renderer reloads during sign-in (e.g. after a
 * failed attempt), the second auth:signedIn message is silently dropped and
 * startup hangs forever.
 *
 * On an invalid UID, logs a warning and keeps listening — the renderer may
 * reload and send a valid UID. Only resolves/cleans-up on a valid UID.
 * Rejects after 5 minutes if the event never fires.
 */
function waitForAuthFromRenderer(): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ipcMain.removeListener('auth:signedIn', handler);
      reject(new Error('[auth] Sign-in timeout: renderer did not emit auth:signedIn within 5 minutes'));
    }, 5 * 60 * 1000);

    function handler(_event: Electron.IpcMainEvent, uid: string): void {
      if (typeof uid !== 'string' || uid.trim().length < 20) {
        console.warn(`[auth] Invalid UID from renderer: "${uid}" — waiting for retry`);
        return; // keep listener alive
      }
      clearTimeout(timeout);
      ipcMain.removeListener('auth:signedIn', handler);
      resolve(uid.trim());
    }

    ipcMain.on('auth:signedIn', handler);
  });
}
