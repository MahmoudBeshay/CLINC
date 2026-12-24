import { defineConfig } from '@playwright/test';
import { MANUAL_PROXY_URL } from './helpers/manual-proxy';

/**
 * Phase 2.5 E2E (docs/08-testing-strategy.md).
 *
 * Determinism pins — CI (Task 9) runs exactly this:
 * - workers: 1  → the patient loop owns phone +201002000001 and the OTP
 *   rate limit is 5 requests/min/phone; parallel workers would collide.
 * - retries: 1  → one automatic retry on flakes; a second failure fails the gate.
 * - reset-before-run (`npm run db:reset`) is the runner's job, not the config's.
 *
 * Manual runs (E2E_BASE_URL set against a non-default web origin) route the
 * browser through a local forward proxy (helpers/manual-proxy.ts): Playwright
 * request interception cannot relay the chat WebSocket upgrade (any
 * registered route kills the ws://<api>/api/v1/ws handshake with close 1006),
 * so the origin/CSP bridging that used to live in local-origin-bridge.ts now
 * happens in the proxy. The proxy server itself is started ONCE by
 * globalSetup (helpers/e2e-manual-setup.ts — runner process only; config
 * module scope is re-imported by every worker and must not bind the port)
 * and closed by globalTeardown. In CI no proxy is configured — the topology
 * is the compose default (web :3000 === the API's WEB_URL) and nothing needs
 * bridging.
 *
 * Note: this Playwright version loads config files as plain objects (no async
 * config), so only a static proxy URL can live here.
 */
const MANUAL_RUN = process.env.E2E_BASE_URL !== undefined;

export default defineConfig({
  testDir: 'specs',
  workers: 1,
  retries: 1,
  // Manual runs only: the setup/teardown modules start/stop the proxy in the
  // runner process. CI: neither hook exists — zero behavior change.
  ...(MANUAL_RUN
    ? {
        globalSetup: './helpers/e2e-manual-setup.ts',
        globalTeardown: './helpers/e2e-manual-teardown.ts',
      }
    : {}),
  use: {
    // CI boots the compose stack on :3000 (the default — unchanged).
    // `E2E_BASE_URL` overrides for manual runs against other hosts/ports.
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    trace: 'on-first-retry',
    ...(MANUAL_RUN ? { proxy: { server: MANUAL_PROXY_URL } } : {}),
  },
});
