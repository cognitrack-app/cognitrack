const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Enforce synthetic configuration before launching the real app.
const config = require('../dist-electron/firebase-config.json');
assert.equal(config.FIREBASE_PROJECT_ID, 'demo-cognitrack',
  'Build with the synthetic Firebase settings in CI before running smoke tests.');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cognitrack-smoke-'));
try {
  const args = [path.join(__dirname, 'smoke-entry.cjs'), '--local-renderer'];
  if (process.argv.includes('--no-sandbox')) args.push('--no-sandbox');
  const env = { ...process.env, COGNITRACK_SMOKE_PROFILE: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require('electron'), args, {
    env,
    stdio: 'inherit',
    timeout: 45_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? `Electron exit: ${result.signal}`);
} finally {
  fs.rmSync(profile, { recursive: true, force: true });
}
