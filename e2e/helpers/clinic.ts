/**
 * E2E clinic API helpers (Phase 2.5, Task 6) — the staff-side steps that
 * have no web screen yet.
 *
 * Why API, not UI (documented deviation, see task-6-report.md):
 * - The staff web app (Phase 2) ships the dashboard, walk-in, visit and lab
 *   screens — there is NO patient-registration screen and NO staff booking
 *   screen (booking UI exists only in the patient portal, which is
 *   patient-OTP-scoped and out of scope for staff loops).
 * - The dashboard check-in button renders only for appointments whose slot
 *   falls on the CURRENT Cairo day; the seeded schedule is Mon/Wed and past
 *   slots are unbookable, so a clock-independent check-in must go through
 *   PATCH /appointments/{id}/status.
 *
 * These helpers drive those steps against the staff API with the same
 * seeded principal the spec logs in as in the UI. Every step the app DOES
 * screen (staff login, patient search, the clinical visit screen, the lab
 *   work queue) is driven and asserted in the UI by the specs.
 */
import { API_URL } from './auth';

export interface Slot {
  /** Cairo calendar date (YYYY-MM-DD) the slot belongs to. */
  date: string;
  /** Slot start, ISO UTC (availability endpoint shape). */
  start: string;
}

/** Cairo calendar date, `offsetDays` days from now (same formula as the app). */
export function cairoDateStr(offsetDays: number): string {
  const shifted = new Date(Date.now() + offsetDays * 86_400_000 + 3 * 3_600_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Find up to `max` available slots (chronological) for a doctor within the
 * next 14 Cairo days. Uses the availability endpoint with a STAFF token
 * (branch-scoped server-side). The seeded schedule is Mon/Wed
 * 09:00–14:00 Cairo, so the window always carries dozens of slots; a
 * short result means the run is inside the final slot of the last scheduled
 * day in the window.
 */
export async function findAvailableSlots(
  token: string,
  max: number,
  doctorUserId: string,
  branchId: string
): Promise<Slot[]> {
  const found: Slot[] = [];
  for (let offset = 0; offset <= 14 && found.length < max; offset++) {
    const date = cairoDateStr(offset);
    const res = await fetch(
      `${API_URL}/doctors/${doctorUserId}/availability?date=${date}&branch=${branchId}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) continue; // not scheduled on this day / outside the 30-day window
    const body = (await res.json()) as {
      data?: { slots?: { start: string; available: boolean }[] };
    };
    for (const s of body.data?.slots ?? []) {
      if (s.available) found.push({ date, start: s.start });
      if (found.length >= max) break;
    }
  }
  return found;
}

export interface RegisteredPatient {
  id: string;
  mobile: string;
  fullNameAr: string;
}

/** POST /patients (REC/BA/SA) — staff-side patient registration. */
export async function registerPatient(
  token: string,
  input: { fullNameAr: string; mobile: string; gender?: string; dob?: string; bloodType?: string }
): Promise<RegisteredPatient> {
  const res = await fetch(`${API_URL}/patients`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as { data?: { patient?: RegisteredPatient } };
  if (!res.ok || !body.data?.patient) {
    throw new Error(`registerPatient failed: HTTP ${res.status}`);
  }
  return body.data.patient;
}

export interface BookedAppointment {
  id: string;
  status: string;
  slotStart: string;
  patientId: string;
}

/** POST /appointments (staff booking; patientId required, source 'reception'). */
export async function bookAppointment(
  token: string,
  input: {
    doctorUserId: string;
    branchId: string;
    slotStart: string;
    patientId: string;
    source?: string;
  }
): Promise<BookedAppointment> {
  const res = await fetch(`${API_URL}/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as {
    data?: BookedAppointment;
    error?: { code?: string; message?: string };
  };
  if (!res.ok || !body.data) {
    throw new Error(
      `bookAppointment failed: HTTP ${res.status} ${body.error?.code ?? ''} ${body.error?.message ?? ''}`.trim()
    );
  }
  return body.data;
}

export interface CheckedInAppointment {
  id: string;
  status: string;
  /** Present when the check-in opened a visit (Task 12 contract). */
  visitId?: string;
}

/** PATCH /appointments/{id}/status → CHECKED_IN (REC/BA/SA only; opens the visit). */
export async function checkInAppointment(token: string, id: string): Promise<CheckedInAppointment> {
  const res = await fetch(`${API_URL}/appointments/${id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status: 'CHECKED_IN' }),
  });
  const body = (await res.json()) as {
    data?: CheckedInAppointment;
    error?: { code?: string; message?: string };
  };
  if (!res.ok || !body.data) {
    throw new Error(
      `checkInAppointment failed: HTTP ${res.status} ${body.error?.code ?? ''} ${body.error?.message ?? ''}`.trim()
    );
  }
  return body.data;
}

/** GET /labs/queue?status= row (LabOrderDto shape, ids + test + patientName). */
export interface LabQueueRow {
  id: string;
  visitId: string;
  labTestId: string;
  status: string;
  patientName: string | null;
  test?: { id: string; nameAr: string; nameEn: string; resultType: string; unit: string | null };
  result?: { valueNumeric: string | null; valueText: string | null } | null;
}

/** GET /labs/queue?status=ordered|result_ready (branch-scoped server-side). */
export async function listLabQueue(
  token: string,
  status: 'ordered' | 'result_ready'
): Promise<LabQueueRow[]> {
  const res = await fetch(`${API_URL}/labs/queue?status=${status}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await res.json()) as { data?: LabQueueRow[] };
  if (!res.ok) throw new Error(`listLabQueue failed: HTTP ${res.status}`);
  return body.data ?? [];
}
