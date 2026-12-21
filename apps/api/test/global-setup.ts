import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';

const pExecFile = promisify(execFile);
const apiDir = path.resolve(__dirname, '..');
// Prisma CLI entry (spawn `node <cli>` directly: `npx` is not spawnable on Windows without a shell).
// npm workspaces may hoist the package to the repo root, so walk up to find it.
function findPrismaCli(from: string): string {
  let dir = from;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'node_modules/prisma/build/index.js');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('prisma CLI not found walking up from ' + from);
}
const prismaCli = findPrismaCli(apiDir);

/**
 * Prepares the test database (cms_test) before the suite:
 * 1. `prisma db push` — apply schema (fresh state, no migration history needed for tests)
 * 2. lockdown — enforce INSERT-only audit_log so tests exercise the real DB-level guarantee
 */
export async function setup(): Promise<void> {
  process.env.NODE_ENV = 'test';
  const env = {
    ...process.env,
    DATABASE_URL: 'postgresql://cms_app:cms_app@localhost:5432/cms_test?schema=public',
    APP_DB_USER: 'cms_app',
  };

  await pExecFile(
    process.execPath,
    [prismaCli, 'db', 'push', '--skip-generate', '--force-reset', '--accept-data-loss'],
    {
      cwd: apiDir,
      env,
      timeout: 120_000,
    }
  );
  await pExecFile(process.execPath, [path.join(apiDir, 'prisma/lockdown.mjs')], {
    env,
    timeout: 30_000,
  });
}

export async function teardown(): Promise<void> {
  // nothing to clean: force-reset on next run
}
