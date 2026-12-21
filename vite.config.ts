import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const target = `http://127.0.0.1:${process.env.WORKBENCH_PORT ?? 47800}`;
const appVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export default defineConfig({
  root: 'web',
  plugins: [react()],
  define: {
    __SHOAL_VERSION__: JSON.stringify(appVersion),
  },
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': target,
      '/ws': { target, ws: true },
    },
  },
  test: { root: '.', include: ['server/**/*.test.ts', 'web/src/**/*.test.ts'] },
});
