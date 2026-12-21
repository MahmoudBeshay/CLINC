/**
 * Shared domain types for the Clinic Management System.
 * Single source of truth for enums/constants used by api and web.
 */

// ---------- Roles & tenancy ----------

export const STAFF_ROLES = ['super_admin', 'branch_admin', 'doctor', 'receptionist'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Token claim that separates the two portals. Patient tokens cannot reach staff endpoints. */
export type PrincipalType = 'staff' | 'patient';

export interface StaffPrincipal {
  type: 'staff';
  userId: string;
  role: StaffRole;
  /** Branches the staff member may act on. Super admin: all (empty = unrestricted). */
  branchIds: string[];
}

export interface PatientPrincipal {
  type: 'patient';
  userId: string;
  patientId: string;
}

export type Principal = StaffPrincipal | PatientPrincipal;

// ---------- Branch-scoping ----------

/**
 * Data-access scope. Repositories MUST apply this to every branch-scoped query.
 * `null` = unrestricted (super admin only, enforced by the scoping service).
 */
export type BranchScope = { branchIds: string[] } | null;

// ---------- Money & common ----------

export type Currency = 'EGP';
export const CURRENCY: Currency = 'EGP';

export const TIMEZONE = 'Africa/Cairo';

// ---------- API error shape (docs/06-api-design.md) ----------

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

// Known error codes (extend as features land)
export const ErrorCode = {
  Unauthorized: 'unauthorized',
  Forbidden: 'forbidden',
  NotFound: 'not_found',
  ValidationFailed: 'validation_failed',
  Conflict: 'conflict',
  SlotTaken: 'slot_taken',
  Locked: 'locked',
  RateLimited: 'rate_limited',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

// ---------- Staff / doctor / scheduling (Phase 0) ----------

export const SLOT_MINUTES = [15, 30] as const;
export type SlotMinutes = (typeof SLOT_MINUTES)[number];

export interface BranchDto {
  id: string;
  name: string;
  address?: string;
  phone?: string;
  taxRate: number; // per-branch, default 0 (VAT applicability is an open item)
  active: boolean;
}

export interface DoctorProfileDto {
  id: string;
  userId: string;
  fullName: string;
  specialty?: string;
  slotMinutes: SlotMinutes;
}

export interface DoctorBranchDto {
  doctorId: string;
  branchId: string;
  consultationFee: number;
}

export interface ScheduleEntryDto {
  weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0=Sun
  start: string; // "HH:MM"
  end: string; // "HH:MM"
  breaks: Array<{ start: string; end: string }>;
}
