import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/packages/plugin',
  test: {
    name: '@megamono/plugin',
    watch: false,
    globals: true,
    environment: 'jsdom',
    maxWorkers: 1,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Without this, Nx starts a process per plugin every time a test reads the
    // project graph. Creating four apps started more than 200.
    env: { NX_ISOLATE_PLUGINS: 'false' },
    include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    reporters: ['default'],
    coverage: {
      reportsDirectory: './test-output/vitest/coverage',
      provider: 'v8' as const,
    },
  },
}));
