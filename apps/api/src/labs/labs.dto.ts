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
import { LabResultType } from '@prisma/client';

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
