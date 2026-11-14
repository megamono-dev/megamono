import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    name: 'nx-nativephp',
    watch: false,
    globals: true,
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
