import { IsBoolean, IsDateString, IsOptional, IsString, Matches } from 'class-validator';

const E164 = /^\+\d{8,15}$/;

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
