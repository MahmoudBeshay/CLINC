import { Type } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class CreateBranchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** VAT rate percent (0–30); final applicability TBD with the accountant. */
  @IsOptional()
  @Type(() => Number)
  @Min(0)
  @Max(30)
  taxRate?: number;
}

export class UpdateBranchDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @Type(() => Number)
  @Min(0)
  @Max(30)
  taxRate?: number;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
