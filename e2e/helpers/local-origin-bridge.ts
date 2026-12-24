/**
 * Manual-run origin bridging (no-op in CI).
 *
 * History: this file used to bridge the two manual-run quirks with Playwright
 * request interception (route fetch/fulfill). That mechanism is GONE — route
 * handlers cannot relay a WebSocket 101 handshake, so with any route
 * registered the chat WS (ws://<api>/api/v1/ws) dies with close 1006 and the
 * real-time chat loop is untestable in manual runs.
 *
 * The bridging now happens in a real forward proxy started by
 * playwright.config.ts for manual runs (E2E_BASE_URL set): see
 * manual-proxy.ts. It rewrites the Origin presented to the API (CORS) and
 * patches the dev-mode CSP ('unsafe-eval'), and pipes CONNECT (WebSocket)
 * tunnels untouched.
 *
 * `attachManualRunBridges` is kept as a no-op for the specs (which call it
 * per page); nothing is installed here anymore. In CI the proxy never starts
 * and this function is a no-op as well.
 */
import type { Page } from '@playwright/test';

export const MANUAL_RUN: boolean = process.env.E2E_BASE_URL !== undefined;

/** The origin the API's CORS filter expects (its WEB_URL env). */
export const API_WEB_ORIGIN: string = process.env.E2E_API_WEB_ORIGIN ?? 'http://localhost:3000';

/**
 * Kept for the specs' call sites — the manual-run bridging is done by the
 * proxy configured in playwright.config.ts (manual-proxy.ts), not per page.
 */
export async function attachManualRunBridges(_page: Page): Promise<void> {
  // No-op by design — see file header.
}
