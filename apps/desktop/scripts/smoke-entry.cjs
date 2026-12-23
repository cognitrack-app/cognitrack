const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const profile = process.env.COGNITRACK_SMOKE_PROFILE;
assert.ok(profile && path.basename(profile).startsWith('cognitrack-smoke-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const fail = error => {
  console.error('[smoke] FAILED', error);
  app.exit(1);
};
const timeout = setTimeout(() => fail(new Error('Startup smoke test timed out')), 30_000);
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

const { exerciseStorage } = require('./smoke-storage.cjs');

app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-fail-load', (_ev, code, message) => fail(new Error(`Renderer load: ${code} ${message}`)));
  win.webContents.once('did-finish-load', async () => {
    try {
      // Firebase auth initializes asynchronously. No credentials or real
      // account are used; wait for the real signed-out screen.
      const state = await win.webContents.executeJavaScript(`
        new Promise((resolve, reject) => {
          const until = Date.now() + 10000;
          const check = () => {
            if (document.body.innerText.includes('Continue with Google')) {
              resolve(Boolean(window.electronAPI));
            } else if (Date.now() > until) reject(new Error('Sign-in screen did not render'));
            else setTimeout(check, 100);
          };
          check();
        })
      `);
      assert.equal(state, true);
      const stats = await win.webContents.executeJavaScript('window.electronAPI.getStats()');
      assert.equal(stats.isTracking, false);
      assert.equal(stats.syncStatus.total, 0);
      assert.deepEqual(await win.webContents.executeJavaScript('window.electronAPI.resumeTracking()'),
        { isTracking: false });
      assert.equal(await win.webContents.executeJavaScript('window.electronAPI.syncMobileData()'), null);
      assert.equal(await win.webContents.executeJavaScript("window.electronAPI.getDerivedMetrics()"), null);
      assert.equal(fs.existsSync(path.join(profile, 'db')), false);
      assert.equal(fs.existsSync(path.join(profile, 'accounts-v1')), false);
      const auth = await win.webContents.executeJavaScript('window.electronAPI.getAuthState()');
      assert.ok(auth.revision >= 0, 'Main process must trust this renderer');
      assert.equal(auth.session, null);
      console.log('[smoke] Real Electron main, renderer, preload, IPC and signed-out startup passed');

      // A raw UID signal is insufficient to start tracking or upload.
      await assert.rejects(win.webContents.executeJavaScript("window.electronAPI.signIn('fixture-unverified-user-id')"));
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.deepEqual(await win.webContents.executeJavaScript('window.electronAPI.resumeTracking()'),
        { isTracking: false });
      assert.equal(fs.existsSync(path.join(profile, 'accounts-v1')), false);
      await exerciseStorage(profile);
      clearTimeout(timeout);
      app.quit();
    } catch (error) {
      fail(error);
    }
  });
});

require('../dist-electron/index');
