import { defineConfig } from 'vitest/config';

// Solo las pruebas de integración (necesitan TEST_DATABASE_URL: ver scripts/test-integration.sh).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.integration.test.ts'],
    setupFiles: ['src/test/setup.ts'],
    fileParallelism: false,
  },
});
