/**
 * Playwright globalSetup for the manual-run proxy (manual-run only — the
 * config wires this up only when E2E_BASE_URL is set).
 *
 * Starts the proxy HERE, in the runner process, exactly once: config module
 * scope is re-imported by every worker process, so binding the port there
 * would collide on the first retry. No-op when a proxy is already running
 * (defensive; the config never wires this in CI).
 */
import { startManualProxy } from './manual-proxy';

type ManualProxyRef = { ready?: Promise<void> } | undefined;

export default async function setup(): Promise<void> {
  const existing = (globalThis as Record<string, ManualProxyRef>).__cmsE2EManualProxy;
  if (existing?.ready) {
    await existing.ready;
    return;
  }
  const proxy = startManualProxy({
    apiOrigin: new URL(process.env.API_URL ?? 'http://localhost:3001/api/v1').origin,
    apiWebOrigin: process.env.E2E_API_WEB_ORIGIN ?? 'http://localhost:3000',
    pageOrigin: new URL(process.env.E2E_BASE_URL ?? 'http://localhost:3000').origin,
  });
  (globalThis as Record<string, unknown>).__cmsE2EManualProxy = proxy;
  await proxy.ready;
}
