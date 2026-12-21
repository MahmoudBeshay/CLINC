/**
 * Minimal staff session client (Phase 0).
 * Tokens live in localStorage (client-side only; no cookie session in Phase 0).
 * Refresh-token rotation is server-side; the client re-logins when the access
 * token (15 min) expires — auto-refresh lands with Phase 1 polish.
 */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1';

const TOKEN_KEY = 'cms_staff_access_token';

export function getAccessToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setAccessToken(token: string): void {
  window.localStorage.setItem(TOKEN_KEY, token);
}

export function clearAccessToken(): void {
  window.localStorage.removeItem(TOKEN_KEY);
}

export interface StaffMe {
  id: string;
  role: string;
  branchIds: string[];
  type: 'staff';
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(code ? `${code} (${status})` : `HTTP ${status}`);
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getAccessToken();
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
      /* non-JSON error body */
    }
    throw new ApiError(res.status, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function staffLogin(phone: string, password: string, totpCode?: string): Promise<string> {
  const res = await fetch(`${API_URL}/auth/staff/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password, ...(totpCode ? { totpCode } : {}) }),
  });
  const body = await res.json();
  if (!res.ok) {
    throw new ApiError(res.status, body?.error?.code);
  }
  setAccessToken(body.accessToken);
  return body.accessToken as string;
}
