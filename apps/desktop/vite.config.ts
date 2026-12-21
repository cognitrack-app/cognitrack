import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { validateFirebaseEnvironment } from '../../packages/api-client/src/firebaseConfig';

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  // The main process and renderer use the same validated public configuration.
  define: Object.fromEntries(Object.entries(validateFirebaseEnvironment(JSON.parse(
    fs.readFileSync(path.resolve(__dirname, 'dist-electron/firebase-config.json'), 'utf8'),
  ))).map(([key, value]) => [`process.env.${key}`, JSON.stringify(value)])),
  build: {
    outDir: path.resolve(__dirname, 'dist-renderer'),
    emptyOutDir: true,
    sourcemap: process.env.NODE_ENV === 'development' ? 'inline' : false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
