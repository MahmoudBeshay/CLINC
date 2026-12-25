import { expect, test } from '@playwright/test';
import { API_URL, DEV_PASSWORD, staffLogin, staffUiLogin } from '../helpers/auth';
import { registerPatient } from '../helpers/clinic';
import { attachManualRunBridges } from '../helpers/local-origin-bridge';

/**
 * docs/08-testing-strategy.md — core loop: *Billing: complete → invoice →
 * pay → receipt* (Phase 3).
 *
 * 1. API (REC token): register the fixture patient, open a walk-in visit,
 *    order 2 labs (DOCTOR token — the lab-order endpoint is DOCTOR-only),
 *    complete the visit (DOCTOR token).
 * 2. API assert: the auto-draft invoice exists — 3 items (1 CONSULTATION +
 *    2 LAB), status OPEN, paid 0.00 (the AC6 precondition).
 * 3. UI: REC logs in at /staff/login → /staff/billing → the invoice row
 *    (patient AR name + phone) → opens it → records a FULL CASH payment →
 *    the badge flips to PAID.
 * 4. UI: receipt sheet — ?lang=ar renders rtl with the patient AR name +
 *    total; ?lang=en renders ltr.
 * 5. API assert: GET /invoices/{id} — status PAID, paid === total.
 *
 * Setup is API-only (documented deviation, same rationale as the doctor
 * loop): the clinical steps exist only as API for REC/DOC, and the money
 * steps (the UI under test) all happen on the real screens.
 *
 * Determinism pins: this spec owns phone +201555000003 (receptionist loop
 * owns +201555000001, doctor loop owns +201555000002, the patient/chat
 * loops own the seeded dev patient +201002000001). The fixture patient is
 * registered per run with a fixed AR name — the /staff/billing row lookup
 * filters on that name, so other suites' invoices never collide.
 */

const REC_PHONE = '+201001000004'; // seeded REC, Branch A (seed.ts)
// (DOCTOR token comes from staffLogin('DOCTOR') — +201001000003 in auth.ts)
const PATIENT_PHONE = '+201555000003'; // owned by this spec
const PATIENT_NAME_AR = 'مريض حلقة الفواتير';
const BRANCH_A = 'branch-a';
const DOCTOR_A = 'user-doctor-a';
const LABS = ['lab-fbs', 'lab-cbc']; // seeded catalog (seed.ts)

interface ApiBody<T> {
  data?: T;
  error?: { code?: string; message?: string };
}

/** Thin API client for the setup/assertion steps (same style as clinic.ts). */
async function api<T = unknown>(
  method: string,
  path: string,
  token?: string,
  body?: unknown
): Promise<{ status: number; body: ApiBody<T> }> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as ApiBody<T> };
}

interface VisitDto {
  id: string;
  status: string;
}

interface InvoiceListRow {
  id: string;
  status: string;
  total: string;
  paid: string;
  balance: string;
  currency: string;
  patient: { fullNameAr: string; mobile: string };
}

interface InvoiceItemRow {
  id: string;
  description: string;
  qty: number;
  unitPrice: string;
  discount: string;
  itemType: string;
}

interface InvoiceDetailRow extends InvoiceListRow {
  items: InvoiceItemRow[];
  payments: { id: string; amount: string; method: string }[];
}

/** GET /invoices (REC scope) → the row for the fixture patient. */
async function findInvoiceByPhone(token: string, phone: string): Promise<InvoiceListRow> {
  // List envelope is one level: { data: InvoiceListItem[], meta } (no `data` nesting).
  const r = await api<InvoiceListRow[]>('GET', '/invoices?per_page=100', token);
  expect(r.status).toBe(200);
  const rows: InvoiceListRow[] = r.body.data ?? [];
  const row = rows.find((i) => i.patient.mobile === phone);
  if (!row)
    throw new Error(
      `invoice for ${phone} not found (rows: ${rows.map((i) => `${i.patient.mobile}:${i.status}`).join(', ') || 'none'})`
    );
  return row;
}

test('billing core loop: walk-in + 2 labs → complete → auto-draft invoice → full cash payment → PAID → receipt AR/EN', async ({
  page,
}) => {
  // No-op in CI (no E2E_BASE_URL); bridges CSP/CORS for manual runs.
  await attachManualRunBridges(page);

  // ---- API setup: fixture patient + walk-in visit (REC) + 2 labs +
  // ---- complete (DOC — both endpoints are DOCTOR/SA-only, and the visit
  // ---- belongs to the seeded Branch-A doctor, so she may finalize it).
  const rec = await staffLogin('RECEPTIONIST');
  const doc = await staffLogin('DOCTOR');
  const patient = await registerPatient(rec.token, {
    fullNameAr: PATIENT_NAME_AR,
    mobile: PATIENT_PHONE,
    gender: 'male',
  });

  const opened = await api<VisitDto>('POST', '/visits', rec.token, {
    patientId: patient.id,
    doctorId: DOCTOR_A,
    branchId: BRANCH_A,
  });
  expect(opened.status).toBe(201);
  const visitId = opened.body.data!.id;
  expect(opened.body.data!.status).toBe('IN_PROGRESS');

  for (const labTestId of LABS) {
    const ordered = await api('POST', '/labs/orders', doc.token, { visitId, labTestId });
    expect(ordered.status).toBe(201);
  }

  const completed = await api<VisitDto>('POST', `/visits/${visitId}/complete`, doc.token, {});
  expect(completed.status).toBe(200);
  expect(completed.body.data!.status).toBe('COMPLETED');

  // ---- 2. API assert: the auto-draft invoice (AC6 precondition).
  const invoice = await findInvoiceByPhone(rec.token, PATIENT_PHONE);
  expect(invoice.status).toBe('OPEN');
  expect(invoice.paid).toBe('0.00');
  const draft = (await api<InvoiceDetailRow>('GET', `/invoices/${invoice.id}`, rec.token))
    .body.data!;
  expect(draft.items).toHaveLength(3);
  expect(draft.items.map((i) => i.itemType).sort()).toEqual(['CONSULTATION', 'LAB', 'LAB']);
  const total = draft.total; // 2dp string, e.g. "525.00"

  // ---- 3. UI: REC logs in → /staff/billing → the invoice row → open it.
  await staffUiLogin(page, REC_PHONE, DEV_PASSWORD);
  await page.goto('/staff/billing');
  const row = page.locator('tbody tr').filter({ hasText: PATIENT_NAME_AR });
  await expect(row).toBeVisible();
  await expect(row).toContainText(PATIENT_PHONE);
  await expect(row.locator('span.badge', { hasText: /مفتوحة|Open/ })).toBeVisible();
  await row.getByRole('link', { name: /فاتورة|Invoice/ }).click();

  // Detail: OPEN badge, patient card, 3 item rows, zero payments yet.
  await expect(page.locator('h2 span.muted')).toHaveText(invoice.id.slice(0, 8));
  await expect(page.locator('span.badge', { hasText: /مفتوحة|Open/ }).first()).toBeVisible();
  await expect(page.getByText(PATIENT_NAME_AR)).toBeVisible();
  const itemsCard = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /البنود|Items/ }) });
  await expect(itemsCard.locator('tbody tr')).toHaveCount(3);
  await expect(
    page
      .locator('section.card')
      .filter({ has: page.getByRole('heading', { name: /الدفعات|Payments/ }) })
      .getByText(/لا توجد دفعات|No payments/)
  ).toBeVisible();

  // ---- 4. UI: record a FULL cash payment → the badge flips to PAID.
  await page.locator('#pay-amount').fill(total);
  await page.locator('#pay-method').selectOption('CASH');
  await page.getByRole('button', { name: /تسجيل دفعة|Record payment/ }).click();
  await expect(page.getByRole('status')).toHaveText(/تم تسجيل الدفعة|Payment recorded/);
  await expect(page.locator('span.badge', { hasText: /المدفوع|Paid/ }).first()).toBeVisible();
  const paymentsCard = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /الدفعات|Payments/ }) });
  const payRow = paymentsCard.locator('tbody tr');
  await expect(payRow).toHaveCount(1);
  await expect(payRow).toContainText(total);
  await expect(payRow).toContainText(/نقدي|Cash/);

  // ---- 5. UI: receipt sheet — AR (rtl) and EN (ltr).
  await page.goto(`/staff/billing/${invoice.id}/receipt?lang=ar`);
  const arSheet = page.locator('div[lang="ar"][dir="rtl"]');
  await expect(arSheet).toContainText(PATIENT_NAME_AR);
  await expect(arSheet).toContainText(total);
  await expect(arSheet).toContainText(/المدفوع|Paid/);

  await page.goto(`/staff/billing/${invoice.id}/receipt?lang=en`);
  const enSheet = page.locator('div[lang="en"][dir="ltr"]');
  await expect(enSheet).toHaveCount(1);
  await expect(enSheet).toHaveAttribute('dir', 'ltr');
  await expect(enSheet).toContainText(PATIENT_NAME_AR);
  await expect(enSheet).toContainText(total);

  // ---- 6. API assert: PAID with paid === total.
  const final = (await api<InvoiceDetailRow>('GET', `/invoices/${invoice.id}`, rec.token))
    .body.data!;
  expect(final.status).toBe('PAID');
  expect(final.paid).toBe(final.total);
  expect(final.balance).toBe('0.00');
  expect(final.payments).toHaveLength(1);
  expect(final.payments[0].amount).toBe(total);
  expect(final.payments[0].method).toBe('CASH');
});
