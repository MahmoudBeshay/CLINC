import { defineConfig } from '@playwright/test';

/**
 * Phase 2.5 E2E (docs/08-testing-strategy.md).
 *
 * Determinism pins — CI (Task 9) runs exactly this:
 * - workers: 1  → the patient loop owns phone +201002000001 and the OTP
 *   rate limit is 5 requests/min/phone; parallel workers would collide.
 * - retries: 1  → one automatic retry on flakes; a second failure fails the gate.
 * - reset-before-run (`npm run db:reset`) is the runner's job, not the config's.
 */
export default defineConfig({
  testDir: 'specs',
  workers: 1,
  retries: 1,
  use: {
    // CI boots the compose stack on :3000 (the default — unchanged).
    // `E2E_BASE_URL` overrides for manual runs against other hosts/ports.
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    trace: 'on-first-retry',
  },
});
