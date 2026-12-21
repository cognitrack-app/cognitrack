const { spawn } = require('node:child_process');
const path = require('node:path');

async function main() {
  const { createServer } = await import('vite');
  const appDir = path.resolve(__dirname, '..');
  const server = await createServer({ configFile: path.join(appDir, 'vite.config.ts') });
  await server.listen();
  server.printUrls();

  // The main and preload outputs already exist. Wait for Vite to listen before
  // creating the BrowserWindow; renderer edits still use Vite HMR.
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [appDir], { cwd: appDir, env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => child.kill(signal));
  }
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  }).finally(() => server.close());
  process.exitCode = code;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
