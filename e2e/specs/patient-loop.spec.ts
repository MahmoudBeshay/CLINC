import { expect, test } from '@playwright/test';
import { API_URL, patientLogin, patientUiLogin } from '../helpers/auth';

/**
 * docs/08-testing-strategy.md — core loop 1 (patient):
 * UI OTP login → profile visible → pick branch/doctor/date from the catalog UI
 * → book a slot → appointment appears in history → cancel within the 24h rule
 * → history shows cancelled.
 *
 * Determinism notes (Phase 2.5 pins):
 * - This spec owns phone +201002000001; the OTP rate limit is 5 req/min/phone,
 *   hence workers: 1 in playwright.config.ts. Later loops use distinct phones.
 * - The stack must be reset before each run (`npm run db:reset`): the spec
 *   assumes a freshly seeded DB (no pre-existing appointments in history).
 * - The API is used only to DISCOVER a concrete bookable slot (availability)
 *   so the UI steps have a valid target; every user-visible step is UI.
 */

const PHONE = '+201002000001';
const DEV_OTP = process.env.DEV_OTP ?? '123456';
const BRANCH_A = 'branch-a';
const DOCTOR_A = 'user-doctor-a'; // Dr. Layla Hassan, Branch A (seed.ts)

interface BookableSlot {
  /** Cairo calendar date (YYYY-MM-DD) shown in the date input. */
  date: string;
  /** Slot start, ISO UTC (availability endpoint shape). */
  start: string;
  /** Label the patient portal renders on the slot button (Cairo wall clock). */
  label: string;
}

/** Cairo calendar date, `offsetDays` days from now. */
function cairoDateStr(offsetDays: number): string {
  const shifted = new Date(Date.now() + offsetDays * 86_400_000 + 3 * 3_600_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * API-only slot discovery (the one allowed non-UI step): find the first
 * available slot >= 24h ahead. The 24h floor is what makes the self-cancel
 * step legal (PRD F3: self-cancel free >= 24h before the slot).
 */
async function findBookableSlot(token: string): Promise<BookableSlot> {
  for (let offset = 0; offset <= 14; offset++) {
    const date = cairoDateStr(offset);
    const res = await fetch(
      `${API_URL}/doctors/${DOCTOR_A}/availability?date=${date}&branch=${BRANCH_A}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) continue; // not scheduled on this day / outside the 30-day window
    const body = (await res.json()) as {
      data?: { slots?: { start: string; available: boolean }[] };
    };
    const now = Date.now();
    const slot = (body.data?.slots ?? []).find(
      (s) => s.available && new Date(s.start).getTime() - now >= 24 * 3_600_000
    );
    if (slot) {
      const d = new Date(slot.start);
      return {
        date,
        start: slot.start,
        label: `${d.getUTCHours() + 3}:${String(d.getUTCMinutes()).padStart(2, '0')}`,
      };
    }
  }
  throw new Error('no bookable slot >=24h ahead within 14 days (seed schedule is Mon/Wed)');
}

test('patient core loop: OTP login → profile → book → history → self-cancel', async ({ page }) => {
  // ---- API-only: obtain a token (also warms the profile lookup) and a real
  // ---- bookable slot so the UI has a valid target.
  const { token } = await patientLogin(PHONE, DEV_OTP);
  const slot = await findBookableSlot(token);

  // ---- 1. UI OTP login (real screen: phone → send code → code → verify)
  await patientUiLogin(page, PHONE, DEV_OTP);

  // ---- 2. Profile visible: portal home renders the seeded patient identity
  const profile = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /الملف الشخصي|Profile/ }) });
  await expect(profile).toContainText('مريض تجريبي');
  await expect(profile).toContainText(PHONE);

  // ---- 3. Pick branch / doctor / date from the catalog UI
  const booking = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /حجز موعد|Book an appointment/ }) });
  const branchSelect = booking.locator('#book-branch');
  await expect(branchSelect.locator('option', { hasText: 'Branch A — Nile' })).toHaveCount(1);
  await branchSelect.selectOption({ value: BRANCH_A });

  const doctorSelect = booking.locator('#book-doctor');
  await expect(doctorSelect.locator('option', { hasText: 'Dr. Layla Hassan' })).toHaveCount(1);
  await doctorSelect.selectOption({ value: DOCTOR_A });

  await booking.locator('#book-date').fill(slot.date);

  // ---- 4. Book the discovered slot (button labelled with the Cairo wall time)
  const slotButton = booking.getByRole('button', { name: slot.label, exact: true });
  await expect(slotButton).toBeEnabled();
  await slotButton.click();

  // The confirmed slot flips to "booked" (disabled) in the UI.
  await expect(
    booking.getByRole('button', { name: new RegExp(`^${slot.label} · `) })
  ).toBeDisabled();

  // ---- 5. Appointment appears in history as SCHEDULED
  const history = page
    .locator('section.card')
    .filter({ has: page.getByRole('heading', { name: /مواعيدي|My appointments/ }) });
  const row = history.locator('tbody tr');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('SCHEDULED');

  // ---- 6. Self-cancel (legal: slot is >= 24h ahead) → 7. history shows cancelled
  await row.getByRole('button', { name: /إلغاء|Cancel/ }).click();
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('CANCELLED');
  await expect(row.getByRole('button', { name: /إلغاء|Cancel/ })).toHaveCount(0);
});
