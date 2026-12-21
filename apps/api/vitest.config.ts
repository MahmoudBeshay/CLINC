import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // SWC instead of esbuild: NestJS DI relies on design:paramtypes metadata,
  // which esbuild does not emit. decoratorMetadata + legacyDecorator match
  // tsconfig (experimentalDecorators/emitDecoratorMetadata).
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: {
          legacyDecorator: true,
          decoratorMetadata: true,
          useDefineForClassFields: false,
        },
        target: 'es2022',
      },
    }),
  ],
  test: {
    environment: 'node',
    // Suites share the single cms_test DB: run files serially to avoid
    // cross-suite interference and worker memory pressure (native argon2).
    fileParallelism: false,
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://cms_test_app:cms_test_app@localhost:5432/cms_test?schema=public',
      JWT_ACCESS_SECRET: 'test-access-secret-test-access-secret-0000',
      JWT_REFRESH_SECRET: 'test-refresh-secret-test-refresh-secret-0000',
      JWT_ACCESS_TTL: '15m',
      JWT_REFRESH_TTL_DAYS: '7',
      WEB_URL: 'http://localhost:3000',
    },
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
