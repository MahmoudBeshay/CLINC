import { IsBoolean, IsDateString, IsOptional, IsString, Matches } from 'class-validator';

const E164 = /^\+\d{8,15}$/;

// ---------- Patient 360 timeline (Phase 2, Task 9) ----------
// Response types for GET /patients/{id}/timeline. Shapes mirror the
// visits/labs DTO mappers (same vitals keys, numeric-as-string rule) —
// co-located here with the patients DTOs; no cross-module wiring.

/** Vitals as carried on the visit (canonical stored keys; all optional). */
export interface TimelineVitals {
  temperatureC?: number;
  bpSystolic?: number;
  bpDiastolic?: number;
  heartRate?: number;
  weightKg?: number;
  heightCm?: number;
  spo2?: number;
}

export interface TimelineDiagnosisDto {
  id: string;
  text: string;
  icd10Code: string | null;
  isPrimary: boolean;
  createdAt: Date;
}

export interface TimelineNoteDto {
  id: string;
  type: string;
  body: string;
  authorId: string;
  createdAt: Date;
}

export interface TimelineRxLineDto {
  medication: string;
  dose: string;
  route: string;
  frequency: string;
  duration: string;
  notes?: string | null;
}

export interface TimelineResultDto {
  /** String, 2dp — numeric rule (money/numeric are strings in DTOs). */
  valueNumeric: string | null;
  valueText: string | null;
  enteredBy: string;
  enteredAt: Date;
  source: string;
}

export interface TimelineVisitEntry {
  kind: 'visit';
  at: Date; // visit.startedAt
  visitId: string;
  branchId: string;
  doctorName: string;
  status: string;
  vitals: TimelineVitals | null;
  diagnoses: TimelineDiagnosisDto[];
  notes: TimelineNoteDto[];
  appointmentId: string | null;
}

export interface TimelineLabEntry {
  kind: 'lab';
  at: Date; // lab order createdAt
  labOrderId: string;
  testNameAr: string;
  testNameEn: string;
  status: string;
  result: TimelineResultDto | null;
}

export interface TimelinePrescriptionEntry {
  kind: 'prescription';
  at: Date; // prescription.issuedAt (falls back to the visit's startedAt)
  visitId: string;
  doctorName: string;
  lines: TimelineRxLineDto[];
  issuedAt: Date | null;
}

export type TimelineEntry = TimelineVisitEntry | TimelineLabEntry | TimelinePrescriptionEntry;

export interface TimelineDto {
  patient: {
    id: string;
    fullNameAr: string;
    fullNameEn: string | null;
    mobile: string;
    dob: Date | null;
    gender: string | null;
    bloodType: string | null;
    allergies: string | null;
    active: boolean;
  };
  /** Sorted by `at` DESC. */
  entries: TimelineEntry[];
}

export class CreatePatientDto {
  @IsString()
  fullNameAr!: string;

  @IsOptional()
  @IsString()
  fullNameEn?: string;

  @IsOptional()
  @IsDateString()
  dob?: string; // YYYY-MM-DD

  @IsOptional()
  @IsString()
  gender?: string;

  @IsString()
  @Matches(E164, { message: 'mobile must be E.164, e.g. +201001234567' })
  mobile!: string;

  @IsOptional()
  @IsString()
  nationalId?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  bloodType?: string;

  @IsOptional()
  @IsString()
  allergies?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdatePatientDto {
  @IsOptional()
  @IsString()
  fullNameAr?: string;

  @IsOptional()
  @IsString()
  fullNameEn?: string;

  @IsOptional()
  @IsDateString()
  dob?: string;

  @IsOptional()
  @IsString()
  gender?: string;

  @IsOptional()
  @IsString()
  nationalId?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  bloodType?: string;

  @IsOptional()
  @IsString()
  allergies?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean; // false deactivates (hides from search, preserves data)
}

// ---------- Patient portal (Phase 3, Task 11) ----------

/** GET /me/timeline lab row: valueText = valueNumeric != null ? String(valueNumeric) : valueText ?? ''. */
export interface PatientPortalLabResult {
  nameAr: string;
  unit: string | null;
  valueText: string;
  enteredAt: Date;
  source: string;
}

/** GET /me/timeline prescription line (patient-facing projection of prescription_line). */
export interface PatientPortalRxLine {
  medication: string;
  dose: string;
  route: string;
  frequency: string;
  duration: string;
  notes: string | null;
}

/** One visit row of GET /me/timeline — the caller's own visit only. */
export interface PatientPortalVisit {
  visitId: string;
  startedAt: Date;
  completedAt: Date | null;
  status: string;
  diagnoses: { text: string; icd10Code: string | null; isPrimary: boolean }[];
  prescription: { notes: string | null; lines: PatientPortalRxLine[] } | null;
  labResults: PatientPortalLabResult[];
}

/** GET /me/timeline payload: own visits, startedAt desc, cap 50. */
export interface PatientPortalTimeline {
  visits: PatientPortalVisit[];
}
