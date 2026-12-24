import { expect, test } from '@playwright/test';
import { API_URL, DEV_PASSWORD, patientLogin, patientUiLogin, staffLogin, staffUiLogin } from '../helpers/auth';
import { dbQuery } from '../helpers/db';
import { attachManualRunBridges } from '../helpers/local-origin-bridge';

/**
 * docs/08-testing-strategy.md — core loop: *Chat: send/receive real-time +
 * file upload round-trip* (Phase 3).
 *
 * The dev patient (+201002000001) is the portal patient for this spec: the
 * patient portal login is the only way a patient gets a chat thread, and the
 * seeded dev patient is the only patient with a pre-existing portal identity.
 *
 * ROLE DEVIATION (documented): the brief named REC as the staff side. REC
 * cannot see this thread — R11 (chat.service.ts `staffThreads`/`assertStaff
 * Thread`) scopes the inbox to the caller's branches, and a
 * patient-created thread carries the patient's `createdByBranchId`, which is
 * NULL for the seeded dev patient ("threads with no branch are SA-only").
 * The REC-scoped alternative (REC registers a patient, patient logs in via
 * OTP) is currently blocked by product bug P2002 (OTP verify 500s on a
 * staff-registered patient — `patient-otp.service.ts` `resolveIdentity`
 * creates a second patient row, violating `patient.mobile` unique).
 * SUPER_ADMIN is the only role that sees the thread AND receives its
 * in_app notifications (R8: null-branch threads notify SA only).
 *
 * Test split: the real-time assertions (test 1) are the brief's loop and are
 * the part the product currently breaks (see task-16 report: REST sends are
 * not broadcast to the WS room and the R7 auto-reply is never pushed — the
 * web composer sends via REST, the gateway only broadcasts WS chat:send
 * frames, and it emits only the created message, never the auto-reply).
 * Tests 2–3 cover the parts that DO hold (upload round-trip, persistence +
 * notifications) so a single red test 1 cannot hide them.
 *
 * Determinism pins: workers: 1 (OTP 5/min/phone); this spec consumes 2–3
 * OTP requests for the dev patient per run (within the limit with one
 * automatic retry). The R7 auto-reply fires exactly once per thread, so the
 * suite requires a freshly seeded DB (`npm run db:reset`) — same contract as
 * the other loops.
 */

const SA_PHONE = '+201001000001'; // seeded SUPER_ADMIN (seed.ts)
const PATIENT_PHONE = '+201002000001'; // seeded dev patient (patient + chat loops share it read-only here)
const DEV_OTP = process.env.DEV_OTP ?? '123456';

const UPLOAD_PDF_BASE = 'e2e-chat';

/**
 * Per-ATTEMPT tag: Playwright retries re-run the test body in the same
 * process (module-level Date.now() would be frozen), and the thread
 * persists in the DB between attempts — identical texts/names would
 * double up and trip strict mode. Always computed inside the test body.
 */

/** Minimal valid PDF — enough for the magic-byte assertion, well under the cap. */
const TINY_PDF = Buffer.from(
  '%PDF-1.4\n' +
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n' +
    'trailer<</Size 3/Root 1 0 R>>\n%%EOF\n',
  'latin1'
);

interface ApiBody<T> {
  data?: T;
  error?: { code?: string; message?: string };
}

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

/** The ChatThread composer input (shared by both portals). */
function composer(page: import('@playwright/test').Page) {
  return page.getByPlaceholder(/اكتب رسالة|Type a message/);
}

/** The message bubbles render their body in a <p>; the inbox preview does not. */
function bubbleText(page: import('@playwright/test').Page, text: string) {
  return page.locator('p', { hasText: text });
}

/** The staff inbox thread button for the dev patient (matches phone, dir=ltr). */
function staffThreadButton(page: import('@playwright/test').Page) {
  return page.locator('ul li button').filter({ hasText: PATIENT_PHONE });
}

test('chat real-time: patient sends → auto-reply bubble → staff thread ≤5s (no reload) → staff reply reaches patient', async ({
  browser,
}) => {
  const tag = Date.now().toString(36);
  const PATIENT_MSG = `رسالة E2E الفورية من المريض ${tag}`;
  const STAFF_REPLY = `رد E2E من الاستقبال ${tag}`;
  const patientCtx = await browser.newContext();
  const patientPage = await patientCtx.newPage();
  const staffCtx = await browser.newContext();
  const staffPage = await staffCtx.newPage();
  await attachManualRunBridges(patientPage); // no-op in CI
  await attachManualRunBridges(staffPage);

  // ---- 1. Patient: UI OTP login → /patient/chat → send → auto-reply bubble.
  await patientUiLogin(patientPage, PATIENT_PHONE, DEV_OTP);
  await patientPage.goto('/patient/chat');
  await composer(patientPage).fill(PATIENT_MSG);
  await patientPage.getByRole('button', { name: /إرسال|Send/ }).click();
  await expect(bubbleText(patientPage, PATIENT_MSG)).toBeVisible({ timeout: 5000 });

  // R7 one-shot auto-reply: appears in the patient's own view WITHOUT a
  // reload (the brief's real-time expectation).
  await expect(patientPage.getByText(/رد تلقائي|Auto reply/)).toBeVisible({ timeout: 5000 });
  await expect(bubbleText(patientPage, 'تم استلام رسالتك')).toBeVisible({ timeout: 5000 });

  // ---- 2. Staff: UI login → /staff/chat → the thread appears WITHIN 5s —
  // ---- no manual reload (the page has not been reloaded since the send).
  await staffUiLogin(staffPage, SA_PHONE, DEV_PASSWORD);
  await staffPage.goto('/staff/chat');
  const threadBtn = staffThreadButton(staffPage);
  await expect(threadBtn).toBeVisible({ timeout: 5000 });
  await threadBtn.click();
  await expect(bubbleText(staffPage, PATIENT_MSG)).toBeVisible({ timeout: 5000 });

  // ---- 3. Staff replies → the patient context sees it ≤5s, no reload.
  await composer(staffPage).fill(STAFF_REPLY);
  await staffPage.getByRole('button', { name: /إرسال|Send/ }).click();
  await expect(bubbleText(staffPage, STAFF_REPLY)).toBeVisible({ timeout: 5000 });
  await expect(bubbleText(patientPage, STAFF_REPLY)).toBeVisible({ timeout: 5000 });

  await patientCtx.close();
  await staffCtx.close();
});

test('chat file upload round-trip: patient attaches PDF → staff sees the link → presigned URL serves %PDF', async ({
  browser,
}) => {
  test.skip(process.env.E2E_STORAGE !== '1', 'needs --profile storage (E2E_STORAGE=1)');

  const tag = Date.now().toString(36);
  const pdfName = `${UPLOAD_PDF_BASE}-${tag}.pdf`;
  const patientCtx = await browser.newContext();
  const patientPage = await patientCtx.newPage();
  const staffCtx = await browser.newContext();
  const staffPage = await staffCtx.newPage();
  await attachManualRunBridges(patientPage); // no-op in CI
  await attachManualRunBridges(staffPage);

  // ---- Patient: UI login → /patient/chat → attach the generated PDF → send.
  await patientUiLogin(patientPage, PATIENT_PHONE, DEV_OTP);
  await patientPage.goto('/patient/chat');
  await patientPage
    .locator('input[type="file"]')
    .setInputFiles({ name: pdfName, mimeType: 'application/pdf', buffer: TINY_PDF });
  // Pending-attachment line appears (presigned PUT finished).
  await expect(patientPage.getByText(pdfName)).toBeVisible({ timeout: 15000 });
  await patientPage.getByRole('button', { name: /إرسال|Send/ }).click();

  // ---- Staff: UI login → /staff/chat → the message carries the attachment
  // ---- link; fetch the presigned URL and check the magic bytes.
  await staffUiLogin(staffPage, SA_PHONE, DEV_PASSWORD);
  await staffPage.goto('/staff/chat');
  const threadBtn = staffThreadButton(staffPage);
  await expect(threadBtn).toBeVisible({ timeout: 5000 });
  await threadBtn.click();
  const link = staffPage.getByRole('link', { name: pdfName });
  await expect(link).toBeVisible({ timeout: 15000 });
  const href = await link.getAttribute('href');
  expect(href, 'attachment must carry a presigned URL when storage is available').toBeTruthy();
  const res = await fetch(href!);
  expect(res.status).toBe(200);
  const buf = Buffer.from(await res.arrayBuffer());
  expect(buf.subarray(0, 4).toString('latin1')).toBe('%PDF');

  await patientCtx.close();
  await staffCtx.close();
});

test('chat persistence: message rows (patient + staff + auto-reply) and in_app notification rows exist', async ({
  page,
}) => {
  const tag = Date.now().toString(36);
  const API_PATIENT_MSG = `رسالة E2E الحفظ من المريض ${tag}`;
  const API_STAFF_REPLY = `رد E2E على رسالة الحفظ ${tag}`;
  await attachManualRunBridges(page); // no-op in CI

  // ---- Setup (API): patient token + thread + one patient message.
  const { token: patToken, patientId } = await patientLogin(PATIENT_PHONE, DEV_OTP);
  const sa = await staffLogin('SUPER_ADMIN');
  const me = await api<{ threadId: string }>('GET', '/chat/me', patToken);
  expect(me.status).toBe(200);
  const threadId = me.body.data!.threadId;
  const sent = await api('POST', `/chat/threads/${threadId}/messages`, patToken, {
    body: API_PATIENT_MSG,
  });
  expect(sent.status).toBe(201);

  // ---- UI: SA opens /staff/chat → the thread is listed (initial load) with
  // ---- the patient's message → SA replies from the real screen.
  await staffUiLogin(page, SA_PHONE, DEV_PASSWORD);
  await page.goto('/staff/chat');
  const threadBtn = staffThreadButton(page);
  await expect(threadBtn).toBeVisible({ timeout: 5000 });
  await threadBtn.click();
  await expect(bubbleText(page, API_PATIENT_MSG)).toBeVisible({ timeout: 5000 });
  await composer(page).fill(API_STAFF_REPLY);
  await page.getByRole('button', { name: /إرسال|Send/ }).click();
  await expect(bubbleText(page, API_STAFF_REPLY)).toBeVisible({ timeout: 5000 });

  // ---- DB asserts (the `notification` table is write-only from the API —
  // ---- same direct-query pattern as the doctor loop).
  const count = async (sql: string, params: unknown[]): Promise<number> => {
    const [row] = await dbQuery<{ c: number }>(sql, params);
    return row?.c ?? 0;
  };
  expect(
    await count(
      `SELECT count(*)::int AS c FROM chat_message WHERE "threadId" = $1 AND "senderType" = 'PATIENT'`,
      [threadId]
    )
  ).toBeGreaterThanOrEqual(1);
  expect(
    await count(
      `SELECT count(*)::int AS c FROM chat_message WHERE "threadId" = $1 AND "senderType" = 'STAFF' AND "senderId" = $2`,
      [threadId, sa.user.id]
    )
  ).toBeGreaterThanOrEqual(1);
  expect(
    await count(
      `SELECT count(*)::int AS c FROM chat_message WHERE "threadId" = $1 AND "autoReply" = true`,
      [threadId]
    )
  ).toBeGreaterThanOrEqual(1);
  // R8: patient→staff notifies every in-scope SA/BA/REC (SA here) with the
  // threadId ONLY — and staff→patient notifies the patient (in_app).
  expect(
    await count(
      `SELECT count(*)::int AS c FROM notification
        WHERE type = 'chat_message' AND channel = 'in_app'
          AND "userId" = $1 AND payload->>'threadId' = $2`,
      [sa.user.id, threadId]
    )
  ).toBeGreaterThanOrEqual(1);
  expect(
    await count(
      `SELECT count(*)::int AS c FROM notification
        WHERE type = 'chat_message' AND channel = 'in_app'
          AND "userId" = (SELECT "userId" FROM patient WHERE id = $1)
          AND payload->>'threadId' = $2`,
      [patientId, threadId]
    )
  ).toBeGreaterThanOrEqual(1);
});
