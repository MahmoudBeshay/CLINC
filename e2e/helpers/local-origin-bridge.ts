/**
 * Manual-run-only network bridge (no-op in CI).
 *
 * Why this exists: `E2E_BASE_URL` lets a run point at a web server other than
 * the compose default (http://localhost:3000). Two local-stack quirks break
 * that kind of run and need test-side plumbing (the product code is correct
 * for the CI topology, where web :3000 === the API's WEB_URL origin):
 *
 * 1. CSP: a web server started in DEV mode (next dev / NODE_ENV=development)
 *    bundles Next's react-refresh runtime, which calls eval() at load. The
 *    app's production CSP (next.config.ts) blocks it, which kills client
 *    hydration entirely. For manual runs we add 'unsafe-eval' to the web
 *    responses ONLY.
 * 2. CORS: the API allows exactly one origin (the configured WEB_URL,
 *    http://localhost:3000 in .env.example). A browser on another port is
 *    rejected. For manual runs we send that origin on API requests and
 *    rewrite the access-control-allow-origin back to the page origin.
 *
 * In CI neither env is set, so this helper installs nothing.
 */
import type { Page } from '@playwright/test';
import { API_URL } from './auth';

export const MANUAL_RUN: boolean = process.env.E2E_BASE_URL !== undefined;

/** The origin the API's CORS filter expects (its WEB_URL env). */
export const API_WEB_ORIGIN: string = process.env.E2E_API_WEB_ORIGIN ?? 'http://localhost:3000';

export async function attachManualRunBridges(page: Page): Promise<void> {
  if (!MANUAL_RUN) return;
  const pageOrigin = new URL(process.env.E2E_BASE_URL!).origin;
  const apiOrigin = new URL(API_URL).origin;

  await page.context().route('**/*', async (route) => {
    const url = route.request().url();

    // Browser -> API: present the allowed origin; hand the response back to
    // the real page origin so the browser's CORS check passes.
    if (url.startsWith(`${apiOrigin}/`)) {
      const res = await route.fetch({
        headers: { ...route.request().headers(), origin: API_WEB_ORIGIN },
      });
      const headers = { ...res.headers() };
      if (headers['access-control-allow-origin']) {
        headers['access-control-allow-origin'] = pageOrigin;
      }
      await route.fulfill({ response: res, headers });
      return;
    }

    // Web responses: allow eval for dev-mode builds (see header note 1).
    if (url.startsWith(`${pageOrigin}/`)) {
      const res = await route.fetch();
      const headers = { ...res.headers() };
      if (headers['content-security-policy']) {
        headers['content-security-policy'] = headers['content-security-policy'].replace(
          "script-src 'self' 'unsafe-inline'",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
        );
      }
      await route.fulfill({ response: res, headers });
      return;
    }

    await route.continue();
  });
}
