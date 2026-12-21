/**
 * Test database setup (run by test/global-setup.ts, in two phases around `prisma db push`):
 *
 *   node test/db-setup.mjs reset   — drop/create cms_test + a NON-superuser app role
 *   node test/db-setup.mjs grants  — grant table privileges, then lock audit_log
 *                                    to INSERT/SELECT for that role
 *
 * Why a dedicated role: the compose test DB's cms_app is a superuser, and
 * superusers bypass privilege checks — an append-only test run against a
 * superuser proves nothing. cms_test_app mirrors the production split
 * (docs/09-devops.md): full DML on operational tables, INSERT/SELECT on audit_log.
 */
import { Client } from 'pg';

const phase = process.argv[2];
// Admin (superuser) connection: locally cms_app is a plain role and the compose
// superuser is postgres; in CI the service container makes cms_app the superuser.
const SUPERUSER_CANDIDATES = [
  'postgresql://cms_app:cms_app@localhost:5432/postgres',
  'postgresql://postgres:postgres@localhost:5432/postgres',
];
const TEST_ROLE = 'cms_test_app';
const TEST_DB = 'cms_test';

async function connectAdmin() {
  let lastErr;
  for (const url of SUPERUSER_CANDIDATES) {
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
  throw new Error(`no superuser connection for test db setup: ${String(lastErr)}`);
}

const admin = await connectAdmin();

try {
  if (phase === 'reset') {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [TEST_DB]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`DROP ROLE IF EXISTS ${TEST_ROLE}`);
    await admin.query(`CREATE ROLE ${TEST_ROLE} LOGIN PASSWORD 'cms_test_app'`);
    await admin.query(`CREATE DATABASE ${TEST_DB} OWNER cms_app`);
    await admin.query(`GRANT CONNECT ON DATABASE ${TEST_DB} TO ${TEST_ROLE}`);
    console.log(`test db reset: ${TEST_DB} + role ${TEST_ROLE} (non-superuser)`);
  } else if (phase === 'extra-ddl') {
    // DDL that Prisma cannot express — mirrored from the phase-1 migration so
    // the test DB matches prod (`migrate deploy` path).
    const db = new Client({
      connectionString: `postgresql://cms_app:cms_app@localhost:5432/${TEST_DB}`,
    });
    await db.connect();
    await db.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "appointment_slot_claim"
         ON "appointment"("doctorId", "slotStart")
         WHERE "status" IN ('SCHEDULED', 'CHECKED_IN')`
    );
    await db.end();
    console.log('extra-ddl applied: appointment_slot_claim partial unique index');
  } else if (phase === 'grants') {
    const db = new Client({
      connectionString: `postgresql://cms_app:cms_app@localhost:5432/${TEST_DB}`,
    });
    await db.connect();
    await db.query(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE}`);
    // Operational tables: full DML (tests exercise normal CRUD paths).
    await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${TEST_ROLE}`);
    // audit_log: append-only — this is the production guarantee under test.
    await db.query(`REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM ${TEST_ROLE}`);
    await db.query(`GRANT INSERT, SELECT ON public.audit_log TO ${TEST_ROLE}`);
    await db.end();
    console.log(`grants applied: ${TEST_ROLE} has DML on operational tables, INSERT/SELECT on audit_log`);
  } else {
    console.error(`unknown phase: ${phase} (expected reset|extra-ddl|grants)`);
    process.exit(1);
  }
} finally {
  await admin.end();
}
