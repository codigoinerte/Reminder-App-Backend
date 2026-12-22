import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Las de integración necesitan Postgres: `npm run test:integration`.
    exclude: ['src/**/*.integration.test.ts', 'node_modules/**'],
    setupFiles: ['src/test/setup.ts'],
  },
});
