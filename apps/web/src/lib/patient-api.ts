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
