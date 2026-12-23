// k6 load smoke (Phase 2.5, Task 7 — docs/08 §5: "availability API p95 < 300ms").
//
// Runs via `npm run load` → scripts/security-gates.mjs `load` → docker k6 image.
// CI (Task 9) uses the same subcommand; BASE_URL is injected with -e.
//
// Shape: constant 10 VUs for 60 s against the availability endpoint
// (GET /api/v1/doctors/{doctorUserId}/availability?date=YYYY-MM-DD&branch={branchId}),
// the exact URL shape the app's booking UI calls (see e2e/helpers/clinic.ts).
//
// No secrets in this file: the bearer token is minted in setup() for the DEV-ONLY
// seeded receptionist (apps/api/prisma/seed.ts). These credentials are synthetic
// test fixture data, identical to what the E2E specs hardcode.

import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3001';

// Dev seed fixture (apps/api/prisma/seed.ts): receptionist on branch-a.
const LOGIN_PHONE = '+201001000004';
const LOGIN_PASSWORD = 'Dev-Only-Password-123!';
const DOCTOR_USER_ID = 'user-doctor-a';
const BRANCH_ID = 'branch-a';

// Same Cairo calendar-date formula as the app (e2e/helpers/clinic.ts cairoDateStr):
// shift by +3h so the UTC date string is the CAIRO calendar date.
function cairoDateStr(offsetDays) {
  return new Date(Date.now() + offsetDays * 86_400_000 + 3 * 3_600_000).toISOString().slice(0, 10);
}

export const options = {
  // Constant load: 10 VUs, 60 s (docs 08 "under modest concurrency").
  vus: 10,
  duration: '60s',
  thresholds: {
    // Pinned from docs/08 §5 — do not loosen without a documented ruling (plan:
    // threshold change only with justification if it flakes twice on CI).
    'http_req_duration{endpoint:availability}': ['p(95)<300'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

/**
 * Mint the staff bearer and pick a scheduled day for the doctor inside the
 * 30-day booking window. The seeded schedule is Mon/Wed 09:00–14:00 Cairo, so a
 * scheduled day always exists within the next 14 days; probe forward until the
 * endpoint answers 200.
 */
export function setup() {
  const login = http.post(
    `${BASE_URL}/api/v1/auth/staff/login`,
    JSON.stringify({ phone: LOGIN_PHONE, password: LOGIN_PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  if (login.status !== 201) {
    throw new Error(`setup: staff login failed with HTTP ${login.status} (is the dev stack seeded?)`);
  }
  const token = login.json('accessToken');
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('setup: login response has no accessToken');
  }

  for (let offset = 0; offset <= 14; offset++) {
    const date = cairoDateStr(offset);
    const res = http.get(
      `${BASE_URL}/api/v1/doctors/${DOCTOR_USER_ID}/availability?date=${date}&branch=${BRANCH_ID}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (res.status === 200) {
      const slots = res.json('data.slots');
      if (Array.isArray(slots) && slots.length > 0) {
        console.log(`setup: availability date for load = ${date} (${slots.length} slots)`);
        return { token, date };
      }
    }
  }
  throw new Error('setup: no scheduled availability day found within the next 14 Cairo days');
}

export default function (data) {
  const res = http.get(
    `${BASE_URL}/api/v1/doctors/${DOCTOR_USER_ID}/availability?date=${data.date}&branch=${BRANCH_ID}`,
    {
      headers: { Authorization: `Bearer ${data.token}` },
      tags: { endpoint: 'availability' },
    }
  );
  check(res, {
    'status is 200': (r) => r.status === 200,
    'slots array present': (r) => {
      try {
        return Array.isArray(r.json('data.slots'));
      } catch {
        return false;
      }
    },
  });
}
