const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const result = spawnSync(require('electron'), [path.join(__dirname, 'smoke-storage.cjs')], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
  timeout: 30_000,
});
assert.equal(result.status, 0, result.error?.message ?? `Electron exit: ${result.signal}`);
