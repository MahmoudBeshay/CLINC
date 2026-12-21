/**
 * Post-migration DB lockdown: enforce the append-only audit_log at the database level.
 * The app connects as a restricted role; audit_log may only be INSERTed, never
 * UPDATEd/DELETEd (docs/05-data-model.md, ADR-0010, acceptance #5).
 *
 * Usage: npm run db:lockdown   (reads DATABASE_URL; role name from APP_DB_USER, default cms_app)
 */
import { Client } from 'pg';

const url = process.env.DATABASE_URL;
const role = process.env.APP_DB_USER ?? 'cms_app';
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

const client = new Client({ connectionString: url });
await client.connect();

try {
  await client.query('CREATE SCHEMA IF NOT EXISTS public');
  // Idempotent: revoke then (re)assert the audit policy.
  await client.query(`REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM ${role}`);
  await client.query(`GRANT INSERT, SELECT ON public.audit_log TO ${role}`);
  console.log(`lockdown applied: role ${role} has INSERT/SELECT only on audit_log`);
} finally {
  await client.end();
}
