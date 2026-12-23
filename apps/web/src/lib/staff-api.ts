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
