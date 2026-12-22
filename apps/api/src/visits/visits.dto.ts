import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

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

/**
 * Vitals patch body: all fields optional, range-checked (docs/06 Phase 2).
 * An empty object is rejected by the service (vitals_empty).
 */
export class VitalsDto {
  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(25)
  @Max(45)
  temperatureC?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(50)
  @Max(300)
  bpSystolic?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(50)
  @Max(300)
  bpDiastolic?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(20)
  @Max(300)
  heartRate?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(1)
  @Max(400)
  weightKg?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(30)
  @Max(250)
  heightCm?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(50)
  @Max(100)
  spo2?: number;
}

/**
 * Correction body (Task 4, ADR-0010). Corrections are only accepted on
 * COMPLETED visits and go through POST /visits/{id}/corrections — the only
 * clinical write allowed after the lock.
 */
export class AddCorrectionDto {
  @IsString()
  @IsNotEmpty()
  body!: string;
}

/** Note body. Only `note` is handled in Task 3; `correction` is Task 4's own endpoint. */
export class AddNoteDto {
  @IsIn(['note', 'correction'])
  type!: 'note' | 'correction';

  @IsString()
  @IsNotEmpty()
  body!: string;
}

/** Diagnosis body. Adding a primary demotes the current primary (same transaction). */
export class AddDiagnosisDto {
  @IsString()
  @IsNotEmpty()
  text!: string;

  @IsOptional()
  @IsString()
  icd10Code?: string;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

/** One e-prescription line (Phase 2, Task 5). Plain strings; lengths per docs/06. */
export class RxLineDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  medication!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  dose!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  route!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  frequency!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  duration!: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

/**
 * Prescription save body (Phase 2, Task 5): at least one line (empty -> 400).
 * Every save REPLACES ALL lines of the visit's single prescription.
 */
export class SavePrescriptionDto {
  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => RxLineDto)
  lines!: RxLineDto[];
}

/** Prescription as returned by GET/POST /visits/{id}/prescription. */
export interface PrescriptionDto {
  id: string;
  visitId: string;
  doctorId: string;
  notes: string | null;
  issuedAt: Date | null;
  lines: RxLineDto[];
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
