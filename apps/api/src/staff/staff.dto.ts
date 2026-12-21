import { ArrayMinSize, IsArray, IsBoolean, IsEnum, IsOptional, IsString, Max, MaxLength, Min, MinLength, IsUUID } from 'class-validator';
import { StaffRole } from '@prisma/client';

export class CreateStaffDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  fullName!: string;

  @IsString()
  @MinLength(6)
  @MaxLength(20)
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  email?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @IsEnum(StaffRole)
  role!: StaffRole;

  @IsArray()
  @IsString({ each: true })
  @IsUUID(undefined, { each: true })
  @ArrayMinSize(1)
  branchIds!: string[];
}

export class UpdateStaffDto {
  /** Deactivation hides and preserves — no hard delete for any role (ADR-0010). */
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @IsOptional()
  @IsEnum(StaffRole)
  role?: StaffRole;
}

export class CreateDoctorDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  fullName!: string;

  @IsString()
  @MinLength(6)
  @MaxLength(20)
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  email?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  specialty?: string;

  @IsOptional()
  @Min(5)
  @Max(120)
  slotMinutes?: number;

  @IsArray()
  @IsString({ each: true })
  @IsUUID(undefined, { each: true })
  @ArrayMinSize(1)
  branchIds!: string[];
}
