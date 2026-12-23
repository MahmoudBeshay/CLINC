import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { LabOrderStatus, LabResultSource, LabResultType } from '@prisma/client';

/** POST /lab-tests (Phase 2, Task 6): SA/BA only. */
export class CreateLabTestDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  nameAr!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  nameEn!: string;

  /** numeric(10,2) money — validated as a number, serialized as a string. */
  @IsNumber({ allowNaN: false })
  @Min(0)
  price!: number;

  @IsIn([LabResultType.NUMERIC, LabResultType.TEXT])
  resultType!: LabResultType;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  unit?: string;
}

/** PATCH /lab-tests/{id} (Task 6): partial update, incl. `active: false` (deactivation). */
export class UpdateLabTestDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  nameAr?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  nameEn?: string;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(0)
  price?: number;

  @IsOptional()
  @IsIn([LabResultType.NUMERIC, LabResultType.TEXT])
  resultType?: LabResultType;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  unit?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

/** LabTestDto: price is a STRING (numeric money rule). */
export interface LabTestDto {
  id: string;
  nameAr: string;
  nameEn: string;
  price: string;
  resultType: LabResultType;
  unit: string | null;
  active: boolean;
}

/** POST /labs/orders (Phase 2, Task 7): DOCTOR (own in_progress visit) only. */
export class CreateLabOrderDto {
  @IsString()
  @IsNotEmpty()
  visitId!: string;

  @IsString()
  @IsNotEmpty()
  labTestId!: string;
}

/** GET /labs/queue?status= (Phase 2, Task 8): work-queue status filter. */
export class LabQueueQueryDto {
  @IsIn(['ordered', 'result_ready'])
  status!: 'ordered' | 'result_ready';
}

/**
 * POST /labs/orders/{id}/result (Task 8): the field matching the test's
 * resultType is required — enforced in the service (422 lab_result_type_mismatch)
 * because it depends on the test row, not on the payload alone.
 */
export class EnterLabResultDto {
  @IsOptional()
  @IsNumber({ allowNaN: false })
  valueNumeric?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  valueText?: string;
}

/** LabResultDto (Tasks 8/9): valueNumeric is a STRING (numeric money rule). */
export interface LabResultDto {
  valueNumeric: string | null;
  valueText: string | null;
  enteredBy: string;
  enteredAt: Date;
  source: LabResultSource;
}

/**
 * LabOrderDto (Tasks 8/9/14): optional joins — test (LabTestDto),
 * patientName (Arabic display name), result (null until entered).
 */
export interface LabOrderDto {
  id: string;
  visitId: string;
  branchId: string;
  labTestId: string;
  status: LabOrderStatus;
  orderedBy: string;
  createdAt: Date;
  test?: LabTestDto;
  patientName?: string;
  result?: LabResultDto | null;
}
