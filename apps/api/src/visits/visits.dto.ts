import { IsString } from 'class-validator';

/** Walk-in body (docs/06-api-design.md Phase 2): { patientId, doctorId, branchId }. */
export class OpenWalkInVisitDto {
  @IsString()
  patientId!: string;

  /** The doctor's user id (same convention as booking's doctorUserId). */
  @IsString()
  doctorId!: string;

  /** Target branch of the new visit — validated against the caller's visible branches. */
  @IsString()
  branchId!: string;
}

/** Vitals as carried on the visit (all fields optional, numeric). */
export interface Vitals {
  temperatureC?: number;
  bpSystolic?: number;
  bpDiastolic?: number;
  heartRate?: number;
  weightKg?: number;
  heightCm?: number;
  spo2?: number;
}

export interface VisitDto {
  id: string;
  branchId: string;
  appointmentId: string | null;
  patientId: string;
  doctorId: string;
  status: string;
  startedAt: Date;
  completedAt: Date | null;
}

export interface DiagnosisDto {
  id: string;
  text: string;
  icd10Code: string | null;
  isPrimary: boolean;
  createdAt: Date;
}

export interface ClinicalNoteDto {
  id: string;
  type: string;
  body: string;
  authorId: string;
  createdAt: Date;
}

export interface VisitDetailDto extends VisitDto {
  patient: {
    id: string;
    fullNameAr: string;
    fullNameEn: string | null;
    mobile: string;
    dob: Date | null;
    gender: string | null;
    bloodType: string | null;
    allergies: string | null;
  };
  vitals: Vitals | null;
  diagnoses: DiagnosisDto[];
  notes: ClinicalNoteDto[];
}
