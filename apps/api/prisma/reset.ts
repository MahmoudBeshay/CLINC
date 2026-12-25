/**
 * Deterministic DB reset (Phase 2.5, Task 3): truncate all operational tables,
 * then re-run the idempotent seed (prisma/seed.ts) — no behavior of its own.
 *
 * Usage:
 *   - `npm run db:reset` (root) / `npm run db:reset -w @cms/api` → dev `cms` DB
 *     (DATABASE_URL from the root .env via dotenv-cli).
 *   - In-process: `import { resetDatabase } from './reset'` — used by
 *     test/seed-reset.test.ts against cms_test, and later by E2E (Tasks 5/6)
 *     and the CI verify job (Task 9).
 *
 * Ruling (documented per the task brief): the TRUNCATE runs over a single
 * SUPERUSER connection with `TRUNCATE ... CASCADE`. This is dev/test tooling
 * only — it is never reachable from the API, and the app's DB role (cms_app in
 * dev, cms_test_app in tests) never holds TRUNCATE, so the application itself
 * can never wipe data. The superuser lookup mirrors test/db-setup.mjs
 * (cms_app first, postgres second; in CI the service container makes cms_app
 * the superuser). CASCADE makes FK order irrelevant; the table list still
 * puts children first for readability.
 */
import { Client } from 'pg';
import { seed } from './seed';

// All 27 tables in the schema (children first; TRUNCATE ... CASCADE makes the
// order safe regardless).
const ALL_TABLES = [
  'prescription_line',
  'lab_result',
  'diagnosis',
  'clinical_note',
  'prescription',
  'lab_order',
  'visit',
  'appointment',
  'notification',
  'audit_log',
  'staff_assignment',
  'doctor_branch',
  'doctor_schedule',
  'refresh_token',
  'otp_code',
  'job',
  // Phase 3 (billing + chat) — children first: chat_file -> chat_message ->
  // chat_thread; invoice_item/payment -> invoice.
  'chat_file',
  'chat_message',
  'chat_thread',
  'invoice_item',
  'payment',
  'invoice',
  'doctor',
  'patient',
  'lab_test',
  'user',
  'branch',
];

/** Connect to the target database as a superuser (candidates mirror db-setup.mjs). */
async function connectAdmin(db: string, host: string, port: string): Promise<Client> {
  const candidates = [
    `postgresql://cms_app:cms_app@${host}:${port}/${db}`,
    `postgresql://postgres:postgres@${host}:${port}/${db}`,
  ];
  let lastErr: unknown;
  for (const url of candidates) {
    const c = new Client({ connectionString: url });
    try {
      await c.connect();
      const { rows } = await c.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
      if (rows[0]?.rolsuper) return c;
      await c.end();
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `no superuser connection for db reset (${db}@${host}:${port}): ${String(lastErr)}`
  );
}

/** Truncate every operational table, then re-run the idempotent seed. */
export async function resetDatabase(): Promise<void> {
  const dbUrl = new URL(process.env.DATABASE_URL ?? '');
  const db = dbUrl.pathname.replace(/^\//, '') || 'cms';
  const host = dbUrl.hostname || 'localhost';
  const port = dbUrl.port || '5432';

  const admin = await connectAdmin(db, host, port);
  try {
    // Single connection, single statement: CASCADE makes this FK-safe by
    // construction (dev/test tooling ruling — see file header).
    await admin.query(`TRUNCATE ${ALL_TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`);
  } finally {
    await admin.end();
  }

  console.log(`db:reset truncated ${ALL_TABLES.length} tables in ${db}`);

  // Re-run the existing idempotent seed in-process (same code path as
  // `npm run prisma:seed`; inherits DATABASE_URL from the environment).
  await seed();
  console.log('db:reset complete (deterministic seeded state)');
}

// Run only when executed directly (tsx prisma/reset.ts), not when imported.
const scriptName = process.argv[1]?.split(/[\\/]/).pop();
if (scriptName === 'reset.ts') {
  resetDatabase().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
