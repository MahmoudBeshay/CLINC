/**
 * Staff API client (Phase 2, Task 12). Reuses the staff session machinery from
 * lib/api.ts — access token in localStorage, re-login on 15-min expiry
 * (apiFetch attaches the bearer; there is no separate refresh client yet, see
 * the api.ts header note). All shapes mirror the API responses exactly.
 */
import { apiFetch } from './api';

export type AppointmentStatus =
  | 'SCHEDULED'
  | 'CHECKED_IN'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'NO_SHOW';

/** GET /appointments/today row (branch-scoped server-side). */
export interface TodayAppointment {
  id: string;
  branchId: string;
  patientId: string;
  doctorId: string;
  slotStart: string; // ISO
  slotMinutes: number;
  status: AppointmentStatus;
  source: string;
  cancelReason: string | null;
  cancelBy: string | null;
  createdAt: string;
  updatedAt: string;
  patient: { fullNameAr: string; mobile: string };
  doctor: { userId: string; user: { fullName: string } };
  visit: { id: string } | null;
}

/** PATCH /appointments/{id}/status row; check-in responses add visitId. */
export type StatusChangeResult = {
  id: string;
  branchId: string;
  patientId: string;
  doctorId: string;
  slotStart: string;
  slotMinutes: number;
  status: AppointmentStatus;
  source: string;
  cancelReason: string | null;
  cancelBy: string | null;
  createdAt: string;
  updatedAt: string;
  visitId?: string;
};

/** POST /visits response row (walk-in). */
export interface VisitRow {
  id: string;
  branchId: string;
  appointmentId: string | null;
  patientId: string;
  doctorId: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
}

/** GET /patients?search= row (staff-scoped). */
export interface PatientSearchResult {
  id: string;
  fullNameAr: string;
  fullNameEn: string | null;
  mobile: string;
  gender: string | null;
  dob: string | null;
}

/** Catalog doctor option (public catalog shape; id = doctor's user id). */
export interface DoctorOption {
  id: string;
  fullName: string;
  specialty: string | null;
  branches: { branchId: string; consultationFee: string }[];
}

/** Catalog branch option (public catalog shape). */
export interface BranchOption {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
}

export async function todayList(): Promise<TodayAppointment[]> {
  const res = await apiFetch<{ data: TodayAppointment[] }>('/appointments/today');
  return res.data;
}

export async function setAppointmentStatus(
  id: string,
  status: AppointmentStatus,
  cancelReason?: string
): Promise<StatusChangeResult> {
  const res = await apiFetch<{ data: StatusChangeResult }>(`/appointments/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status, ...(cancelReason ? { cancelReason } : {}) }),
  });
  return res.data;
}

/**
 * Walk-in visit (POST /visits). `doctorId` is the doctor's user id — the
 * catalog convention (the API validates branch assignment server-side).
 */
export async function createWalkInVisit(input: {
  patientId: string;
  doctorId: string;
  branchId: string;
}): Promise<VisitRow> {
  const res = await apiFetch<{ data: VisitRow }>('/visits', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.data;
}

export async function searchPatients(q: string): Promise<PatientSearchResult[]> {
  const res = await apiFetch<{ data: PatientSearchResult[]; meta: { page: number; total: number } }>(
    `/patients?search=${encodeURIComponent(q)}&per_page=10`
  );
  return res.data;
}

/** Doctors the staff member can use (catalog; optional branch filter). */
export async function doctors(branchId?: string): Promise<DoctorOption[]> {
  const res = await apiFetch<{ data: DoctorOption[] }>(
    `/doctors${branchId ? `?branch=${encodeURIComponent(branchId)}` : ''}`
  );
  return res.data;
}

/** All active branches (public catalog). */
export async function branches(): Promise<BranchOption[]> {
  const res = await apiFetch<{ data: BranchOption[] }>('/branches');
  return res.data;
}

// ---------- Visit screen (Phase 2, Task 13) ------------------------------
// Shapes mirror apps/api visits.dto.ts / patients.dto.ts / labs.dto.ts.
// Dates serialize as ISO strings over JSON.

export type VisitStatus = 'IN_PROGRESS' | 'COMPLETED';

/** Vitals as carried on the visit (canonical stored keys; range-checked server-side). */
export interface Vitals {
  temperatureC?: number;
  bpSystolic?: number;
  bpDiastolic?: number;
  heartRate?: number;
  weightKg?: number;
  heightCm?: number;
  spo2?: number;
}

export interface VisitDiagnosis {
  id: string;
  text: string;
  icd10Code: string | null;
  isPrimary: boolean;
  createdAt: string;
}

export interface VisitNote {
  id: string;
  type: 'NOTE' | 'CORRECTION';
  body: string;
  authorId: string;
  createdAt: string;
}

export interface VisitPatient {
  id: string;
  fullNameAr: string;
  fullNameEn: string | null;
  mobile: string;
  dob: string | null;
  gender: string | null;
  bloodType: string | null;
  allergies: string | null;
}

/** GET /visits/{id} (DOC own / BA branch / SA). */
export interface VisitDetail extends VisitRow {
  status: VisitStatus;
  patient: VisitPatient;
  vitals: Vitals | null;
  diagnoses: VisitDiagnosis[];
  notes: VisitNote[];
}

/** One e-prescription line (plain strings, lengths enforced server-side). */
export interface RxLine {
  medication: string;
  dose: string;
  route: string;
  frequency: string;
  duration: string;
  notes?: string;
}

/** GET/POST /visits/{id}/prescription row (null until first save). */
export interface Prescription {
  id: string;
  visitId: string;
  doctorId: string;
  notes: string | null;
  issuedAt: string | null;
  lines: RxLine[];
}

// ---------- Labs (Phase 2, Tasks 6/7/8/14) --------------------------------

/** GET /lab-tests row (catalog, clinic-wide; price is a string). */
export interface LabTest {
  id: string;
  nameAr: string;
  nameEn: string;
  price: string;
  resultType: 'NUMERIC' | 'TEXT';
  unit: string | null;
  active: boolean;
}

/** LabResultDto: valueNumeric is a STRING (numeric money rule). */
export interface LabResult {
  valueNumeric: string | null;
  valueText: string | null;
  enteredBy: string;
  enteredAt: string;
  source: string;
}

/** POST /labs/orders response (201). */
export interface LabOrder {
  id: string;
  visitId: string;
  branchId: string;
  labTestId: string;
  status: 'ORDERED' | 'RESULT_READY' | 'EXTERNAL';
  orderedBy: string;
  createdAt: string;
  test?: LabTest;
  patientName?: string;
  result?: LabResult | null;
}

/** GET /labs/queue?status= row (LabOrderDto with test + patientName + result). */
export type LabQueueOrder = LabOrder;

/** POST /lab-tests input — price is a NUMBER on the wire (string in responses). */
export interface CreateLabTestInput {
  nameAr: string;
  nameEn: string;
  price: number;
  resultType: LabTest['resultType'];
  unit?: string;
}

/** PATCH /lab-tests/{id} input — partial; active:false is deactivation (no delete). */
export interface UpdateLabTestInput {
  nameAr?: string;
  nameEn?: string;
  price?: number;
  resultType?: LabTest['resultType'];
  unit?: string;
  active?: boolean;
}

// ---------- Patient 360 timeline (Phase 2, Task 9) ------------------------

export interface TimelineVisitEntry {
  kind: 'visit';
  at: string;
  visitId: string;
  branchId: string;
  doctorName: string;
  status: string;
  vitals: Vitals | null;
  diagnoses: VisitDiagnosis[];
  notes: VisitNote[];
  appointmentId: string | null;
}

export interface TimelineLabEntry {
  kind: 'lab';
  at: string;
  labOrderId: string;
  testNameAr: string;
  testNameEn: string;
  status: string;
  result: { valueNumeric: string | null; valueText: string | null } | null;
}

export interface TimelinePrescriptionEntry {
  kind: 'prescription';
  at: string;
  visitId: string;
  doctorName: string;
  lines: RxLine[];
  issuedAt: string | null;
}

export type TimelineEntry = TimelineVisitEntry | TimelineLabEntry | TimelinePrescriptionEntry;

export interface Timeline {
  patient: VisitPatient & { active: boolean };
  /** Sorted by `at` DESC. */
  entries: TimelineEntry[];
}

// ---------- Visit screen functions ----------------------------------------

export async function getVisit(visitId: string): Promise<VisitDetail> {
  const res = await apiFetch<{ data: VisitDetail }>(`/visits/${visitId}`);
  return res.data;
}

/** PATCH /visits/{id}/vitals — merges provided fields; empty object is 400. */
export async function updateVitals(visitId: string, vitals: Vitals): Promise<VisitDetail> {
  const res = await apiFetch<{ data: VisitDetail }>(`/visits/${visitId}/vitals`, {
    method: 'PATCH',
    body: JSON.stringify(vitals),
  });
  return res.data;
}

/** POST /visits/{id}/notes — type `note` (corrections use their own endpoint). */
export async function addNote(visitId: string, body: string): Promise<VisitNote> {
  const res = await apiFetch<{ data: VisitNote }>(`/visits/${visitId}/notes`, {
    method: 'POST',
    body: JSON.stringify({ type: 'note', body }),
  });
  return res.data;
}

export async function addDiagnosis(
  visitId: string,
  input: { text: string; icd10Code?: string; isPrimary?: boolean }
): Promise<VisitDiagnosis> {
  const res = await apiFetch<{ data: VisitDiagnosis }>(`/visits/${visitId}/diagnoses`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.data;
}

export async function removeDiagnosis(visitId: string, diagnosisId: string): Promise<void> {
  await apiFetch<{ data: null }>(`/visits/${visitId}/diagnoses/${diagnosisId}`, {
    method: 'DELETE',
  });
}

/** GET /visits/{id}/prescription — null until the first save. */
export async function getPrescription(visitId: string): Promise<Prescription | null> {
  const res = await apiFetch<{ data: Prescription | null }>(`/visits/${visitId}/prescription`);
  return res.data;
}

/** POST /visits/{id}/prescription — replaces ALL lines. */
export async function savePrescription(
  visitId: string,
  input: { notes?: string; lines: RxLine[] }
): Promise<Prescription> {
  const res = await apiFetch<{ data: Prescription }>(`/visits/${visitId}/prescription`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.data;
}

/** POST /visits/{id}/complete — returns the refreshed (COMPLETED) detail. */
export async function completeVisit(visitId: string): Promise<VisitDetail> {
  const res = await apiFetch<{ data: VisitDetail }>(`/visits/${visitId}/complete`, {
    method: 'POST',
  });
  return res.data;
}

/** POST /visits/{id}/corrections — the only clinical write after the lock. */
export async function addCorrection(visitId: string, body: string): Promise<VisitNote> {
  const res = await apiFetch<{ data: VisitNote }>(`/visits/${visitId}/corrections`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  });
  return res.data;
}

/** GET /patients/{id}/timeline — SA/BA/DOC (REC 403). */
export async function getTimeline(patientId: string): Promise<Timeline> {
  const res = await apiFetch<{ data: Timeline }>(`/patients/${patientId}/timeline`);
  return res.data;
}

/** GET /lab-tests?search= — active catalog (SA/BA/DOC). */
export async function listLabTests(search?: string): Promise<LabTest[]> {
  const res = await apiFetch<{ data: LabTest[] }>(
    `/lab-tests${search ? `?search=${encodeURIComponent(search)}` : ''}`
  );
  return res.data;
}

/** POST /labs/orders — DOCTOR (own in-progress visit) only, API-enforced. */
export async function orderLab(visitId: string, labTestId: string): Promise<LabOrder> {
  const res = await apiFetch<{ data: LabOrder }>('/labs/orders', {
    method: 'POST',
    body: JSON.stringify({ visitId, labTestId }),
  });
  return res.data;
}

/** GET /labs/queue?status=ordered|result_ready — branch-scoped server-side (FIFO). */
export async function labQueue(status: 'ordered' | 'result_ready'): Promise<LabQueueOrder[]> {
  const res = await apiFetch<{ data: LabQueueOrder[] }>(`/labs/queue?status=${status}`);
  return res.data;
}

/**
 * POST /labs/orders/{id}/result (201, refreshed order). Send the ONE field
 * matching test.resultType: { valueNumeric } or { valueText } — the server
 * 422s a mismatch (lab_result_type_mismatch).
 */
export async function enterLabResult(
  orderId: string,
  input: { valueNumeric?: number; valueText?: string }
): Promise<LabQueueOrder> {
  const res = await apiFetch<{ data: LabQueueOrder }>(`/labs/orders/${orderId}/result`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.data;
}

/** POST /lab-tests — SA/BA only (API-enforced). 409 lab_test_name_taken. */
export async function createLabTest(input: CreateLabTestInput): Promise<LabTest> {
  const res = await apiFetch<{ data: LabTest }>('/lab-tests', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.data;
}

/** PATCH /lab-tests/{id} — SA/BA only. 404 lab_test_not_found. */
export async function updateLabTest(id: string, input: UpdateLabTestInput): Promise<LabTest> {
  const res = await apiFetch<{ data: LabTest }>(`/lab-tests/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.data;
}
