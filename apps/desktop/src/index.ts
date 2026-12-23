// Load build-generated settings before Firebase-dependent imports.
import './electron/main/loadFirebaseConfig';
import path from 'node:path';
import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, net, dialog, clipboard, type IpcMainInvokeEvent } from 'electron';
import { onAuthChange, registerDevice, writeDesktopSession } from '@cognitrack/api-client';
import { AccountController, AccountLease, openAccountStorage } from './electron/main/accounts';
import { firebaseAuthBackend } from './electron/main/firebaseAuthBackend';
import { registerIpcHandlers } from './electron/main/ipcHandlers';
import { ActiveWindowTracker } from './electron/main/activeWindowTracker';
import { BrowserBridge } from './electron/main/browserBridge';
import { getDeviceId } from './electron/main/deviceId';
import { persistDirtyBatches } from './electron/main/batchProcessor';
import { ensureAccessibilityPermission } from './electron/main/macPermissions';
import { getTodayDateString } from './electron/main/utils';
import { HeartbeatSync } from '@cognitrack/sync-engine';
import type { TrayStats } from './electron/preload/index';
import {
  ADAPTIVE_SYNC_MIN_INTERVAL_MS, ADAPTIVE_SYNC_MAX_INTERVAL_MS,
  ADAPTIVE_SYNC_LOAD_DELTA_THRESHOLD_PCT, ADAPTIVE_SYNC_VELOCITY_DELTA_THRESHOLD,
  ADAPTIVE_SYNC_JITTER_MS,
} from '@cognitrack/shared';

let accounts: AccountController<DesktopRuntime> | undefined;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let shutdownInProgress = false;
let unsubscribeAuth: (() => void) | undefined;

function refreshTray(): void { tray?.setContextMenu(buildTrayMenu()); }

interface DesktopRuntime extends ReturnType<typeof openAccountStorage> {
  tracker: ActiveWindowTracker;
  browserBridge: BrowserBridge;
  canTrack(): boolean;
  stopBackground(): void;
}

function publishStats(lease: AccountLease, stats: TrayStats): void {
  if (lease.isCurrent() && !shutdownInProgress && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tray:statsUpdate', lease.token, stats);
  }
}

function createRuntime(profile: string, lease: AccountLease): DesktopRuntime {
  const storage = openAccountStorage(profile, lease, { online: () => net.isOnline(), writeSession: writeDesktopSession });
  const tracker = new ActiveWindowTracker(storage.store, () => lease.isCurrent() && !shutdownInProgress);
  const browserBridge = new BrowserBridge(() => lease.isCurrent() && !shutdownInProgress,
    (event, authorized) => tracker.recordBrowserObservation(event, authorized), () => tracker.resetBrowserCapture());
  let permitted = false;
  let stopBatch: (() => void) | undefined;
  let heartbeat: HeartbeatSync | undefined;
  const runtime: DesktopRuntime = {
    ...storage, tracker, browserBridge,
    canTrack: () => permitted && lease.isCurrent() && !shutdownInProgress,
    stopBackground() { browserBridge.close(); tracker.stop(); stopBatch?.(); heartbeat?.stop(); },
    close() { lease.revoke(); runtime.stopBackground(); storage.close(); },
  };
  // Start only once the controller has published this verified account. No
  // network promise can delay retirement or start a tracker after logout.
  queueMicrotask(() => {
    if (!lease.isCurrent() || shutdownInProgress) return;
    void browserBridge.start().then(refreshTray).catch(() => { browserBridge.close(); console.warn('[browser] Local pairing service unavailable'); });
    storage.sync.engine.setOnline(net.isOnline());
    stopBatch = scheduleAdaptiveBatch(runtime);
    heartbeat = HeartbeatSync.create({
      deviceId: lease.deviceId,
      platform: process.platform as 'win32' | 'darwin',
      appVersion: app.getVersion(),
      updateDeviceLastSeen: async () => {
        lease.requireCurrent();
        await registerDevice(lease.uid, lease.deviceId, process.platform as 'win32' | 'darwin', 'CogniTrack Desktop', app.getVersion());
        return { success: lease.isCurrent() };
      },
    });
    void ensureAccessibilityPermission().then(granted => {
      if (!lease.isCurrent() || shutdownInProgress) return;
      permitted = granted;
      if (runtime.canTrack()) tracker.start();
      refreshTray();
    }).catch(() => console.warn('[tracker] Accessibility permission check failed'));
  });
  return runtime;
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) app.quit();

app.whenReady().then(async () => {
  if (!gotTheLock) return;
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'], name: 'CogniTrack' });
  if (process.platform === 'darwin') app.dock?.hide();
  const profile = app.getPath('userData');
  accounts = new AccountController(firebaseAuthBackend, getDeviceId(profile), lease => createRuntime(profile, lease), () => {
    refreshTray();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('auth:changed', accounts?.snapshot());
  });
  unsubscribeAuth = onAuthChange(() => accounts?.checkAuth());
  mainWindow = createPopoverWindow();
  tray = createTray();
  const trusted = (event: IpcMainInvokeEvent): boolean => !shutdownInProgress &&
    Boolean(mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame);
  registerIpcHandlers(token => accounts?.match(token) ?? null, trusted, refreshTray);
  ipcMain.handle('auth:snapshot', event => trusted(event) ? accounts!.snapshot() : { revision: -1, session: null });
  ipcMain.handle('auth:signIn', async (event, credentials: unknown) => {
    if (!trusted(event)) return false;
    try { return await accounts!.signIn(credentials); }
    catch { throw new Error('Sign-in failed. Check credentials and connection.'); }
  });
  ipcMain.handle('auth:signOut', async event => {
    if (!trusted(event)) return;
    try { await accounts!.signOut(); }
    catch { throw new Error('Signed out locally; Firebase sign-out failed.'); }
  });
  if (app.isPackaged || process.argv.includes('--local-renderer')) {
    await mainWindow.loadFile(path.join(__dirname, '../dist-renderer/index.html'));
  } else {
    await mainWindow.loadURL('http://127.0.0.1:5173');
  }
  if (!process.argv.includes('--hidden')) showPopover();
  console.log('[startup] CogniTrack ready; sign-in required before account storage opens');
}).catch(error => {
  console.error('[startup] Failed:', error);
  accounts?.retire();
  dialog.showErrorBox('CogniTrack startup failed', 'Unable to initialize the desktop agent.');
  app.exit(1);
});

app.on('before-quit', event => {
  if (!gotTheLock) return;
  event.preventDefault();
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  const owner = accounts?.current;
  owner?.stopBackground();
  unsubscribeAuth?.();
  void (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (owner?.lease.isCurrent()) {
        persistDirtyBatches(owner.store, owner.sync.engine, owner.lease.uid, owner.lease.deviceId);
        await Promise.race([
          owner.sync.engine.flush(),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); }),
        ]);
      }
    } catch (error) { console.warn('[shutdown] Final batch failed'); }
    finally {
      if (timer) clearTimeout(timer);
      accounts?.retire();
      app.exit(0);
    }
  })();
});
app.on('window-all-closed', () => {});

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

  // The main frame must never navigate to third-party content with the IPC bridge.
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      const authDomain = process.env.FIREBASE_AUTH_DOMAIN;
      if (target.protocol === 'https:' && (
        target.hostname === 'accounts.google.com' || target.hostname === 'apis.google.com' ||
        (target.hostname === authDomain && target.pathname.startsWith('/__/auth/'))
      )) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 500, height: 620, resizable: false, alwaysOnTop: true,
            webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
          },
        };
      }
      if (target.protocol === 'https:') void shell.openExternal(url).catch(console.error);
    } catch { /* Invalid URLs are denied. */ }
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
  const owner = accounts?.current;
  const isTracking = owner?.tracker.isRunning() ?? false;
  return Menu.buildFromTemplate([
    { label: isTracking ? '● Tracking Active' : '○ Tracking Paused', enabled: false },
    { type: 'separator' },
    {
      label: isTracking ? 'Pause Tracking' : 'Resume Tracking',
      enabled: isTracking || Boolean(owner?.canTrack()),
      click: () => {
        const current = accounts?.current;
        if (current?.tracker.isRunning()) current.tracker.stop();
        else if (current?.canTrack()) current.tracker.start();
        refreshTray();
      },
    },
    {
      label: 'Copy browser pairing code', enabled: Boolean(owner?.browserBridge.isReady()),
      click: () => {
        const code = accounts?.current?.browserBridge.createPairingCode();
        if (code) clipboard.writeText(code);
      },
    },
    {
      label: 'Disconnect browser extensions', enabled: Boolean(owner?.browserBridge.isReady()),
      click: () => accounts?.current?.browserBridge.disconnectAll(),
    },
    {
      label: 'Sign Out', enabled: Boolean(owner),
      click: () => { void accounts?.signOut().catch(() => console.warn('[auth] Sign-out failed')); showPopover(); },
    },
    { type: 'separator' },
    { label: 'Quit CogniTrack', click: () => { app.quit(); } },
  ]);
}

/** Per-account adaptive scheduler; all closures capture an immutable runtime. */
function scheduleAdaptiveBatch(owner: DesktopRuntime): () => void {
  let lastSyncedLoadPct = 0;
  let lastSyncedVelocityPeak = 0;
  let lastSyncedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let online = net.isOnline();
  const current = () => !stopped && !shutdownInProgress && owner.lease.isCurrent();
  const run = async (): Promise<void> => {
    if (!current()) return;
    const engine = owner.sync.engine;
    const nowOnline = net.isOnline();
    if (nowOnline !== online) { online = nowOnline; engine.setOnline(online); }
    const date = getTodayDateString();
    try {
      persistDirtyBatches(owner.store, engine, owner.lease.uid, owner.lease.deviceId,
        stats => publishStats(owner.lease, stats), owner.tracker);
      if (!current()) return;
      // Even if there are no events today, retry pending previous days.
      await engine.flush();
      if (!current()) return;
      refreshTray();
      const metrics = owner.store.getDailyMetrics(date);
      if (metrics && (Math.abs(metrics.cognitiveLoadPct - lastSyncedLoadPct) >= ADAPTIVE_SYNC_LOAD_DELTA_THRESHOLD_PCT ||
          Math.abs(metrics.switchVelocityPeak - lastSyncedVelocityPeak) >= ADAPTIVE_SYNC_VELOCITY_DELTA_THRESHOLD)) {
        lastSyncedLoadPct = metrics.cognitiveLoadPct;
        lastSyncedVelocityPeak = metrics.switchVelocityPeak;
        lastSyncedAt = Date.now();
      }
    } catch { if (current()) console.warn('[batch] Account batch failed'); }
    if (current()) {
      const ratio = Math.min(1, (Date.now() - lastSyncedAt) / ADAPTIVE_SYNC_MAX_INTERVAL_MS);
      const wait = Math.round(ADAPTIVE_SYNC_MIN_INTERVAL_MS + (ADAPTIVE_SYNC_MAX_INTERVAL_MS - ADAPTIVE_SYNC_MIN_INTERVAL_MS) * ratio);
      timer = setTimeout(() => { void run(); }, wait + Math.floor(Math.random() * ADAPTIVE_SYNC_JITTER_MS));
    }
  };
  void run();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
