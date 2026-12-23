import { expect, test } from '@playwright/test';
import { DEV_PASSWORD, staffLogin, staffUiLogin } from '../helpers/auth';
import {
  bookAppointment,
  checkInAppointment,
  findAvailableSlots,
  registerPatient,
} from '../helpers/clinic';

/**
 * docs/08-testing-strategy.md — core loop 2 (receptionist):
 * register → book → check-in.
 *
 * Surface mapping (Phase 2 reality — documented deviation, see
 * task-6-report.md §Deviations): the staff web app has NO patient-registration
 * screen and NO staff booking screen, and the dashboard check-in button only
 * renders for appointments whose slot is on the current Cairo day (seeded
 * schedule is Mon/Wed; past slots are unbookable) — so registration, slot
 * discovery, booking and check-in run against the staff API with the same
 * seeded REC principal the spec logs in as in the UI. Every step the app
 * DOES screen is driven in the UI here: the real /staff/login screen, the
 * dashboard, the patient search (walk-in screen) proving the registration
 * took effect, and the RBAC 403 on the clinical visit screen (REC may not
 * read clinical data — which also proves the check-in opened the visit:
 * 403 access-denied, not 404 not-found).
 *
 * Determinism pins (Phase 2.5): this spec owns phone +201555000001 (no other
 * spec uses it) and books the FIRST available slot; the doctor spec books
 * the SECOND — no shared fixtures, fresh `db:reset` state, any order.
 */

const REC_PHONE = '+201001000004'; // seeded REC, Branch A (seed.ts)
const PATIENT_PHONE = '+201555000001'; // owned by this spec
const PATIENT_NAME_AR = 'مريض الاستقبال';
const BRANCH_A = 'branch-a';
const DOCTOR_A = 'user-doctor-a'; // Dr. Layla Hassan, Branch A (seed.ts)

test('receptionist core loop: login → register → book → check-in', async ({ page }) => {
  // ---- API setup with the REC principal (no UI screens exist for these
  // ---- steps — see header; the same principal is used for the UI session).
  const rec = await staffLogin('RECEPTIONIST');

  // Register a NEW patient (unique fixture phone — self-containment).
  const patient = await registerPatient(rec.token, {
    fullNameAr: PATIENT_NAME_AR,
    mobile: PATIENT_PHONE,
    gender: 'male',
    dob: '1988-04-02',
    bloodType: 'O+',
  });
  expect(patient.id).toBeTruthy();
  expect(patient.mobile).toBe(PATIENT_PHONE);

  // Book a REAL available slot (discovered from the availability endpoint —
  // the only booking-safe source of truth; the spec owns the first slot).
  const [slot] = await findAvailableSlots(rec.token, 1, DOCTOR_A, BRANCH_A);
  if (!slot) throw new Error('no available slot within 14 days (seed schedule is Mon/Wed)');
  const appt = await bookAppointment(rec.token, {
    doctorUserId: DOCTOR_A,
    branchId: BRANCH_A,
    slotStart: slot.start,
    patientId: patient.id,
    source: 'reception',
  });
  expect(appt.status).toBe('SCHEDULED');

  // Check in (API: the dashboard button only exists for current-Cairo-day
  // slots — clock-independence). Check-in opens the visit in the same
  // transaction and returns its id (Task 12 contract).
  const checked = await checkInAppointment(rec.token, appt.id);
  expect(checked.status).toBe('CHECKED_IN');
  if (!checked.visitId) throw new Error('check-in did not return a visitId');

  // ---- 1. UI: REC logs in through the real /staff/login screen.
  await staffUiLogin(page, REC_PHONE, DEV_PASSWORD);

  // The staff dashboard renders for the REC session (today's appointments
  // card — the booked slot is a future Cairo day, so the table is empty by
  // design and the row does not leak into another day's view).
  const dashboard = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /اليوم — المواعيد|Today — Appointments/ }) });
  await expect(dashboard).toBeVisible();

  // ---- 2. UI: the registration took effect — the walk-in screen's patient
  // ---- search finds the freshly registered patient by phone.
  await page.goto('/staff/visits/new');
  await expect(
    page.getByRole('heading', { name: /^زيارة مريض مباشر$|^Walk-in visit$/ })
  ).toBeVisible();
  await page.locator('#patient-search').fill(PATIENT_PHONE);
  await page.getByRole('button', { name: PATIENT_PHONE }).click();
  await expect(page.getByText(`${PATIENT_NAME_AR} · ${PATIENT_PHONE}`)).toBeVisible();

  // ---- 3. UI: the check-in opened a visit the REC may NOT read (RBAC:
  // ---- REC 403s the visit read — access-denied, not not-found).
  await page.goto(`/staff/visits/${checked.visitId}`);
  await expect(
    page.getByText(/لا تملك صلاحية الوصول|You do not have access to this visit/)
  ).toBeVisible();
});
