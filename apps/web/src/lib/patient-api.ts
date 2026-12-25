/**
 * Patient session client (Phase 1). Mirrors the staff client: access token in
 * localStorage, re-login on 15-min expiry (auto-refresh is a later polish).
 */
import { ApiError, API_URL } from './api';

const TOKEN_KEY = 'cms_patient_access_token';

export function getPatientToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setPatientToken(token: string): void {
  window.localStorage.setItem(TOKEN_KEY, token);
}

export function clearPatientToken(): void {
  window.localStorage.removeItem(TOKEN_KEY);
}

export { ApiError, API_URL } from './api';

export async function patientApiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getPatientToken();
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    let code: string | undefined;
    try {
      code = (await res.json())?.error?.code;
    } catch {
      /* non-JSON body */
    }
    throw new ApiError(res.status, code);
  }
  return (await res.json()) as T;
}

export async function patientOtpRequest(phone: string): Promise<void> {
  const res = await fetch(`${API_URL}/auth/patient/otp/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body?.error?.code);
}

export interface PatientProfile {
  id: string;
  fullNameAr: string;
  fullNameEn: string | null;
  dob: string | null;
  gender: string | null;
  mobile: string;
  bloodType: string | null;
  allergies: string | null;
}

export async function patientOtpVerify(phone: string, code: string): Promise<PatientProfile> {
  const res = await fetch(`${API_URL}/auth/patient/otp/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, code }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body?.error?.code);
  setPatientToken(body.data.access);
  return body.data.patient as PatientProfile;
}

// ---------- Patient portal self-reads (Phase 3, Task 11; mirrored 1:1) ----------

export interface PatientPortalLabResult {
  nameAr: string;
  unit: string | null;
  /** valueNumeric != null ? String(valueNumeric) : valueText ?? '' (per API dto). */
  valueText: string;
  enteredAt: string;
  source: string;
}

export interface PatientPortalRxLine {
  medication: string;
  dose: string;
  route: string;
  frequency: string;
  duration: string;
  notes: string | null;
}

/** One visit row of GET /me/timeline — dates as ISO strings over the wire. */
export interface PatientPortalVisit {
  visitId: string;
  startedAt: string;
  completedAt: string | null;
  status: string;
  diagnoses: { text: string; icd10Code: string | null; isPrimary: boolean }[];
  prescription: { notes: string | null; lines: PatientPortalRxLine[] } | null;
  /** Lab rows with an entered result only (the API omits pending results). */
  labResults: PatientPortalLabResult[];
}

export interface PatientPortalTimeline {
  visits: PatientPortalVisit[];
}

export async function patientTimeline(): Promise<PatientPortalTimeline> {
  const res = await patientApiFetch<{ data: PatientPortalTimeline }>('/me/timeline');
  return res.data;
}

/** GET /me/invoices row — same money convention as staff InvoiceListItem, minus patient identity. */
export interface PatientInvoiceListItem {
  id: string;
  status: string;
  currency: string;
  subtotal: string;
  discount: string;
  total: string;
  /** Sum of payments including negative refunds; 2-dp string. */
  paid: string;
  /** total - paid, floored at 0; 2-dp string. */
  balance: string;
  createdAt: string;
  issuedAt: string | null;
}

export async function patientInvoices(): Promise<PatientInvoiceListItem[]> {
  const res = await patientApiFetch<{ data: PatientInvoiceListItem[] }>('/me/invoices');
  return res.data;
}

/** GET /me/notifications row (in_app + sms rows alike; own user only). */
export interface PortalNotification {
  id: string;
  type: string;
  channel: string;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

export async function patientNotifications(): Promise<PortalNotification[]> {
  const res = await patientApiFetch<{ data: PortalNotification[] }>('/me/notifications');
  return res.data;
}

/** POST /me/notifications/{id}/read — returns the updated row with readAt stamped. */
export async function markNotificationRead(id: string): Promise<PortalNotification> {
  const res = await patientApiFetch<{ data: PortalNotification }>(`/me/notifications/${id}/read`, {
    method: 'POST',
  });
  return res.data;
}
