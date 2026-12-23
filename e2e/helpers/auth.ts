/**
 * E2E auth helpers (Phase 2.5, Task 5).
 *
 * API-level logins are used IN SPEC for assertions (e.g. fetching a concrete
 * bookable slot from the availability endpoint) and by later loops (Task 6).
 * The UI login flow drives the real /patient/login screen.
 *
 * Identities are the seeded dev fixtures from apps/api/prisma/seed.ts —
 * synthetic data only, same file is the source of truth for phones/passwords.
 */
import type { Page } from '@playwright/test';

export const API_URL: string = process.env.API_URL ?? 'http://localhost:3001/api/v1';

/** Seeded dev password (apps/api/prisma/seed.ts) — dev fixtures only. */
export const DEV_PASSWORD = 'Dev-Only-Password-123!';

/** Seeded staff identities, one per role (seed.ts `people[]`). */
const STAFF_PHONE_BY_ROLE: Record<string, string> = {
  SUPER_ADMIN: '+201001000001',
  BRANCH_ADMIN: '+201001000002', // Branch A
  DOCTOR: '+201001000003', // Dr. Layla Hassan, Branch A
  RECEPTIONIST: '+201001000004', // Branch A
};

export interface StaffPrincipal {
  id: string;
  fullName: string;
  role: string;
  branchIds: string[];
}

export interface StaffLoginResult {
  token: string;
  refreshToken: string;
  user: StaffPrincipal;
}

interface ApiBody {
  [key: string]: unknown;
  error?: { code?: string; message?: string };
}

async function jsonPost(
  path: string,
  body: unknown
): Promise<{ ok: boolean; status: number; body: ApiBody }> {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: json as ApiBody };
}

/**
 * Staff login (POST /auth/staff/login, phone + password; TOTP not enabled in
 * the seed, so no totpCode needed). Returns { token, refreshToken, user }.
 */
export async function staffLogin(role: string): Promise<StaffLoginResult> {
  const phone = STAFF_PHONE_BY_ROLE[role];
  if (!phone) throw new Error(`staffLogin: no seeded phone for role ${role}`);
  const { ok, status, body } = await jsonPost('/auth/staff/login', {
    phone,
    password: DEV_PASSWORD,
  });
  if (!ok) {
    throw new Error(`staffLogin(${role}) failed: HTTP ${status} ${body?.error?.code ?? ''}`.trim());
  }
  const token = body.accessToken;
  const refreshToken = body.refreshToken;
  const user = body.user;
  if (typeof token !== 'string' || typeof refreshToken !== 'string' || !user) {
    throw new Error('staffLogin: unexpected login response shape');
  }
  return { token, refreshToken, user: user as StaffPrincipal };
}

export interface PatientLoginResult {
  token: string;
  /** Patient row id (verify response `data.patient.id`). */
  patientId: string;
}

/**
 * Patient OTP login (POST /auth/patient/otp/request + /verify).
 * Dev code comes from .env DEV_OTP (123456 by default) — pass it in, never
 * read .env from the test.
 *
 * The portal identity is created lazily on first successful verify (W2);
 * pass `fullNameAr` to name a freshly created patient (doctor loop).
 *
 * NOTE: one OTP request burns 1 of the 5/min/phone rate limit — specs run
 * with workers: 1 for this reason.
 */
export async function patientLogin(
  phone: string,
  code: string,
  fullNameAr?: string
): Promise<PatientLoginResult> {
  const req = await jsonPost('/auth/patient/otp/request', { phone });
  if (!req.ok) {
    throw new Error(
      `patientLogin: otp/request failed: HTTP ${req.status} ${req.body?.error?.code ?? ''}`.trim()
    );
  }
  const ver = await jsonPost('/auth/patient/otp/verify', {
    phone,
    code,
    ...(fullNameAr ? { fullNameAr } : {}),
  });
  if (!ver.ok) {
    throw new Error(
      `patientLogin: otp/verify failed: HTTP ${ver.status} ${ver.body?.error?.code ?? ''}`.trim()
    );
  }
  const data = ver.body.data as { access?: string; patient?: { id?: string } } | undefined;
  const token = data?.access;
  const patientId = data?.patient?.id;
  if (typeof token !== 'string')
    throw new Error('patientLogin: no access token in verify response');
  if (typeof patientId !== 'string')
    throw new Error('patientLogin: no patient id in verify response');
  return { token, patientId };
}

/**
 * UI staff login: drive /staff/login — enter phone + password, submit.
 * Asserts arrival at the staff dashboard. TOTP is not enabled in the seed.
 * Locale-tolerant: the portal defaults to Arabic (RTL) and can be toggled to EN.
 */
export async function staffUiLogin(page: Page, phone: string, password: string): Promise<void> {
  await page.goto('/staff/login');
  await page.locator('#staff-phone').fill(phone);
  await page.locator('#staff-password').fill(password);
  await page.getByRole('button', { name: /تسجيل الدخول|Sign in/ }).click();
  await page.waitForURL('**/staff');
}

/**
 * UI patient login: drive /patient/login — enter phone, send code, enter the
 * dev code, verify. Asserts arrival at the portal home.
 * Locale-tolerant: the portal defaults to Arabic (RTL) and can be toggled to EN.
 */
export async function patientUiLogin(page: Page, phone: string, code: string): Promise<void> {
  await page.goto('/patient/login');
  await page.locator('#patient-phone').fill(phone);
  await page.getByRole('button', { name: /إرسال الرمز|Send code/ }).click();
  const codeInput = page.locator('#patient-code');
  await codeInput.waitFor();
  await codeInput.fill(code);
  await page.getByRole('button', { name: /تأكيد|Verify/ }).click();
  await page.waitForURL('**/patient');
}
