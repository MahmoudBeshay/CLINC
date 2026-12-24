/**
 * Playwright globalTeardown for the manual-run proxy (manual-run only).
 * Closes the proxy server registered by playwright.config.ts. No-op when
 * absent (CI never sets it).
 */
type ManualProxyRef = { close?: () => Promise<void> } | undefined;

export default async function teardown(): Promise<void> {
  const proxy = (globalThis as Record<string, ManualProxyRef>).__cmsE2EManualProxy;
  await proxy?.close?.();
}
