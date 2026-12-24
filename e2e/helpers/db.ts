/**
 * Direct read-only Postgres access for E2E assertions that have no API
 * surface (Phase 2.5, Task 6).
 *
 * The `notification` table is write-only from the API — no controller reads
 * it (the patient-portal notifications UI lands with Phase 3) — so the
 * doctor loop's "patient was notified of the lab result" assertion queries
 * the table directly. The dev compose file publishes postgres on
 * localhost:5432 with the creds below; CI (Task 9) runs the same compose
 * stack, so the default holds there. `E2E_DB_URL` overrides for other
 * environments. Queries here are SELECT-only (assertions, never writes).
 */
import pg from 'pg';

const DB_URL = process.env.E2E_DB_URL ?? 'postgres://postgres:postgres@localhost:5432/cms';

export async function dbQuery<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const client = new pg.Client({ connectionString: DB_URL });
  try {
    await client.connect();
    const res = await client.query(sql, params);
    return res.rows as T[];
  } finally {
    await client.end();
  }
}
