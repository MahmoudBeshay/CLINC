import { expect, test } from '@playwright/test';
import { DEV_PASSWORD, patientLogin, staffLogin, staffUiLogin } from '../helpers/auth';
import {
  bookAppointment,
  checkInAppointment,
  findAvailableSlots,
  listLabQueue,
} from '../helpers/clinic';
import { dbQuery } from '../helpers/db';

/**
 * docs/08-testing-strategy.md — core loop 3 (doctor, minus billing/chat):
 * open the check-in appointment → vitals → clinical note → diagnosis →
 * 2-line e-prescription → complete → locked (read-only) → lab result →
 * patient notification row (type `lab_result`).
 *
 * Setup (API — explicitly allowed: the clinical steps are the UI under
 * test, and the setup is self-contained so this spec never depends on the
 * receptionist loop's state):
 * - The fixture patient logs in once with the dev OTP (lazy portal identity,
 *   W2) — REQUIRED so the lab_result notification has a user to notify
 *   (notifications are skipped for patients without a portal account).
 * - The seeded REC token books a REAL available slot (the SECOND one — the
 *   receptionist spec owns the first) and checks it in; the doctor cannot
 *   self-check-in (state machine: REC/BA/SA only).
 * - The visit screen is opened by URL — the same target as the dashboard's
 *   "Open visit" link, which only exists for current-Cairo-day slots; a
 *   clock-independent spec navigates straight to /staff/visits/{id}.
 *
 * Determinism pins: this spec owns phone +201555000002 (distinct from the
 * patient spec's +201002000001 and the receptionist spec's +201555000001);
 * one OTP request per run (5/min/phone limit holds).
 */

const DOCTOR_PHONE = '+201001000003'; // Dr. Layla Hassan, Branch A (seed.ts)
const PATIENT_PHONE = '+201555000002'; // owned by this spec
const PATIENT_NAME_AR = 'مريض حلقة الطبيب';
const BRANCH_A = 'branch-a';
const DOCTOR_A = 'user-doctor-a';
const DEV_OTP = process.env.DEV_OTP ?? '123456';
const TSH = 'lab-tsh'; // seeded test: NUMERIC, unit mIU/L (seed.ts) — TSH (not
// FBS) so this spec's work-queue rows stay unique even when billing-loop
// (which orders FBS + CBC on its walk-in visit) has run first against the
// same seeded DB: the /staff/labs queue lists all pending orders.
const NOTE_TEXT = 'ملاحظة E2E تجريبية';
const DX_TEXT = 'حمى موسمية';

test('doctor core loop: visit → vitals/note/dx/rx → complete → lock → lab result → notification', async ({
  page,
}) => {
  // ---- API setup: fixture patient with a portal identity (lazy, W2) …
  const { patientId } = await patientLogin(PATIENT_PHONE, DEV_OTP, PATIENT_NAME_AR);

  // … and a checked-in appointment for the seeded Branch-A doctor.
  const rec = await staffLogin('RECEPTIONIST');
  const slots = await findAvailableSlots(rec.token, 2, DOCTOR_A, BRANCH_A);
  if (slots.length < 2) throw new Error('fewer than 2 available slots within 14 days');
  const slot = slots[1]; // the receptionist spec owns slots[0]
  const appt = await bookAppointment(rec.token, {
    doctorUserId: DOCTOR_A,
    branchId: BRANCH_A,
    slotStart: slot.start,
    patientId,
    source: 'reception',
  });
  expect(appt.status).toBe('SCHEDULED');
  const checked = await checkInAppointment(rec.token, appt.id);
  expect(checked.status).toBe('CHECKED_IN');
  if (!checked.visitId) throw new Error('check-in did not return a visitId');
  const visitId = checked.visitId;

  // ---- 1. UI: DOC logs in through the real /staff/login screen.
  await staffUiLogin(page, DOCTOR_PHONE, DEV_PASSWORD);
  const dashboard = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /اليوم — المواعيد|Today — Appointments/ }) });
  await expect(dashboard).toBeVisible();

  // ---- 2. UI: open the checked-in visit (same screen the dashboard's
  // ---- "Open visit" link targets).
  await page.goto(`/staff/visits/${visitId}`);
  const patient360 = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /^ملف المريض الشامل$|^Patient 360$/ }) });
  await expect(patient360).toContainText(PATIENT_NAME_AR);
  await expect(patient360).toContainText(PATIENT_PHONE);
  await expect(page.locator('span.badge', { hasText: /قيد التنفيذ|In progress/ })).toBeVisible();

  // ---- 3. Vitals: enter values → save → they persist across a reload.
  const vitals = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /^العلامات الحيوية$|^Vitals$/ }) });
  await page.locator('#v-temperatureC').fill('37.2');
  await page.locator('#v-bpSystolic').fill('120');
  await page.locator('#v-bpDiastolic').fill('80');
  await page.locator('#v-heartRate').fill('72');
  await vitals.getByRole('button', { name: /حفظ|Save/ }).click();
  await page.reload();
  await expect(page.locator('#v-temperatureC')).toHaveValue('37.2');
  await expect(page.locator('#v-heartRate')).toHaveValue('72');

  // ---- 4. Clinical note.
  const notes = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /^الملاحظات$|^Notes$/ }) });
  await notes.locator('textarea').fill(NOTE_TEXT);
  await notes.getByRole('button', { name: /إضافة ملاحظة|Add note/ }).click();
  await expect(notes.getByText(NOTE_TEXT)).toBeVisible();

  // ---- 5. One (primary) diagnosis.
  const dx = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /^التشخيصات$|^Diagnoses$/ }) });
  await dx.getByLabel(/نص التشخيص|Diagnosis text/).fill(DX_TEXT);
  await dx.locator('input[type="checkbox"]').check();
  await dx.getByRole('button', { name: /إضافة تشخيص|Add diagnosis/ }).click();
  await expect(dx.getByText(DX_TEXT)).toBeVisible();
  await expect(dx.locator('span.badge', { hasText: /رئيسي|Primary/ })).toBeVisible();

  // ---- 6. Order the lab that the loop later results (TSH: NUMERIC mIU/L).
  const labs = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /^طلب تحاليل$|^Order labs$/ }) });
  await labs.getByLabel(/^بحث$|^Search$/).fill('TSH');
  await expect(labs.getByText('هرمون الغدة الدرقية')).toBeVisible();
  await labs.getByRole('button', { name: /اطلب|Order/ }).click();
  await expect(
    labs.locator('li', { hasText: 'هرمون الغدة الدرقية' }).getByText(/تم الطلب|Ordered/)
  ).toBeVisible();

  // ---- 7. Save a 2-line e-prescription.
  // (Heading filter is deliberately NOT anchored: after the first save the
  //  heading gains the Saved badge + Print link — an anchored regex would
  //  stop matching the card.)
  const rx = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /الوصفة الطبية|Prescription/ }) });
  const addLine = rx.getByRole('button', { name: /إضافة سطر|Add line/ });
  await addLine.click();
  await addLine.click();
  const rows = rx.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  for (const [i, line] of [
    ['Paracetamol', '500 mg', 'oral', '3 times daily', '5 days'],
    ['Amoxicillin', '250 mg', 'oral', 'twice daily', '7 days'],
  ].entries()) {
    for (let f = 0; f < line.length; f++) {
      await rows.nth(i).locator('input').nth(f).fill(line[f]);
    }
  }
  await rx.getByRole('button', { name: /حفظ|Save/ }).click();
  await expect(rx.locator('span.badge', { hasText: /تم الحفظ|Saved/ })).toBeVisible();

  // ---- 8. Complete the visit (confirm dialog) → the screen locks.
  // The click cannot be awaited before the dialog is accepted: while a modal
  // dialog is pending the click action never resolves (deadlock).
  const dialogPromise = page.waitForEvent('dialog');
  const clickPromise = page.getByRole('button', { name: /إنهاء الزيارة|Complete visit/ }).click();
  const dialog = await dialogPromise;
  expect(dialog.message()).toMatch(/ستُغلَق|locked/i); // the confirm warns about the lock
  await dialog.accept();
  await clickPromise;

  await expect(page.locator('span.badge', { hasText: /مكتمل|Completed/ })).toBeVisible();
  await expect(
    page.getByText(/هذه الزيارة مكتملة ومغلقة|This visit is completed and locked/)
  ).toBeVisible();
  // Read-only: authoring inputs are gone or disabled.
  await expect(page.locator('#v-temperatureC')).toBeDisabled();
  await expect(notes.locator('textarea')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /إنهاء الزيارة|Complete visit/ })).toHaveCount(0);
  // Corrections remain (DOC) — the only post-lock write path.
  await expect(page.getByRole('heading', { name: /^إضافة تصحيح$|^Add correction$/ })).toBeVisible();

  // ---- 9. Lab result (lab work queue UI): ordered row → enter value →
  // ---- row moves to "result ready" with the value + unit.
  // The queue is branch-scoped, not visit-scoped — rows from other specs
  // (billing-loop) may be present, so pin this spec's own row by lab name.
  await page.goto('/staff/labs');
  const ordered = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /تم الطلب|Ordered/ }) });
  const orderedRow = ordered.locator('tbody tr').filter({ hasText: 'هرمون الغدة الدرقية' });
  await expect(orderedRow).toHaveCount(1);
  await orderedRow.locator('input').fill('2.4');
  await orderedRow.getByRole('button', { name: /إدخال النتيجة|Enter result/ }).click();
  await expect(orderedRow).toHaveCount(0);
  const ready = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /النتيجة جاهزة|Result ready/ }) });
  const readyRow = ready.locator('tbody tr').filter({ hasText: 'هرمون الغدة الدرقية' });
  await expect(readyRow).toHaveCount(1);
  // valueNumeric is a 2dp string (numeric-as-string rule — toLabOrderDto).
  await expect(readyRow).toContainText('2.40 mIU/L');

  // ---- 10. Notification row (no API reads the `notification` table — it is
  // ---- write-only until the Phase 3 portal notifications UI — so assert via
  // ---- a direct read-only DB query): a lab_result in_app row for THIS
  // ---- patient (userId) referencing THIS order.
  const queue = await listLabQueue(rec.token, 'result_ready');
  const order = queue.find((q) => q.visitId === visitId && q.labTestId === TSH);
  if (!order) throw new Error('lab order not found in the result_ready queue');
  const [row] = await dbQuery<{ c: number }>(
    `SELECT count(*)::int AS c
       FROM notification
      WHERE type = $1
        AND channel = $2
        AND payload->>$3 = $4
        AND "userId" = (SELECT p."userId" FROM patient p WHERE p.id = $5)`,
    ['lab_result', 'in_app', 'labOrderId', order.id, patientId]
  );
  expect(row?.c ?? 0).toBeGreaterThanOrEqual(1);
});
