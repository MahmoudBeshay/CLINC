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
 * 1. db-setup reset — fresh cms_test + non-superuser app role cms_test_app
 * 2. `prisma db push` — apply schema (as superuser; DDL only)
 * 3. db-setup extra-ddl — DDL Prisma can't express (slot-claim partial index)
 * 4. db-setup grants — DML on operational tables, INSERT/SELECT-only on audit_log
 *    so tests exercise the real DB-level append-only guarantee
 */
export async function setup(): Promise<void> {
  process.env.NODE_ENV = 'test';
  const env = {
    ...process.env,
    DATABASE_URL: 'postgresql://cms_app:cms_app@localhost:5432/cms_test?schema=public',
  };
  const setupScript = path.join(apiDir, 'test/db-setup.mjs');

  await pExecFile(process.execPath, [setupScript, 'reset'], { env, timeout: 60_000 });
  await pExecFile(
    process.execPath,
    [prismaCli, 'db', 'push', '--skip-generate', '--accept-data-loss'],
    {
      cwd: apiDir,
      env,
      timeout: 120_000,
    }
  );
  await pExecFile(process.execPath, [setupScript, 'extra-ddl'], { env, timeout: 60_000 });
  await pExecFile(process.execPath, [setupScript, 'grants'], { env, timeout: 60_000 });
}

export async function teardown(): Promise<void> {
  // nothing to clean: force-reset on next run
}
