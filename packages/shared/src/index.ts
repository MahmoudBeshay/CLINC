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
  InvoiceNotFound: 'invoice_not_found',
  InvoiceNotOpen: 'invoice_not_open',
  InvoicePaid: 'invoice_paid',
  InvoiceVoid: 'invoice_void',
  PaymentAmountInvalid: 'payment_amount_invalid',
  PaymentExceedsBalance: 'payment_exceeds_balance',
  IdempotencyConflict: 'idempotency_conflict',
  RefundAmountInvalid: 'refund_amount_invalid',
  RefundExceedsPaid: 'refund_exceeds_paid',
  VoidRequiresReason: 'void_requires_reason',
  InvoiceBranchRequired: 'invoice_branch_required',
  ThreadNotFound: 'thread_not_found',
  ChatMessageEmpty: 'chat_message_empty',
  UploadTypeNotAllowed: 'upload_type_not_allowed',
  UploadTooLarge: 'upload_too_large',
  StorageUnavailable: 'storage_unavailable',
  // Reports (Phase 3, Task 7)
  ReportRequiresRange: 'report_requires_range',
  DateRangeInvalid: 'date_range_invalid',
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

/* Phase 3 — billing (Phase 3, Task 1) */

export const INVOICE_STATUSES = ['OPEN', 'PARTIALLY_PAID', 'PAID', 'VOID'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const INVOICE_ITEM_TYPES = ['CONSULTATION', 'LAB', 'OTHER'] as const;
export type InvoiceItemType = (typeof INVOICE_ITEM_TYPES)[number];

export const PAYMENT_METHODS = ['CASH', 'CARD', 'FAWRY_CODE', 'OTHER'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/* Phase 3 — chat (Phase 3, Task 2) */

export const CHAT_SENDER_TYPES = ['PATIENT', 'STAFF'] as const;
export type ChatSenderType = (typeof CHAT_SENDER_TYPES)[number];

export const UPLOAD_CONTENT_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
