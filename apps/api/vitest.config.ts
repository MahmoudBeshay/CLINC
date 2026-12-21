import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://cms_app:cms_app@localhost:5432/cms_test?schema=public',
      JWT_ACCESS_SECRET: 'test-access-secret-test-access-secret-0000',
      JWT_REFRESH_SECRET: 'test-refresh-secret-test-refresh-secret-0000',
      WEB_URL: 'http://localhost:3000',
    },
    hookTimeout: 30_000,
    testTimeout: 20_000,
  },
});
