import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@cognitrack/shared': resolve(__dirname, '../packages/shared/dist/index.js') } },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    cacheDir: '/tmp/.vite/functions',
  },
});
