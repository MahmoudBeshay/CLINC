import { IsIn, IsOptional, IsString } from 'class-validator';

export class BookAppointmentDto {
  @IsString()
  doctorUserId!: string;

  @IsString()
  branchId!: string;

  @IsString()
  slotStart!: string; // ISO timestamp

  @IsOptional()
  @IsIn(['reception', 'walk_in', 'patient'])
  source?: string; // staff: reception|walk_in; ignored for patient callers

  @IsOptional()
  @IsString()
  patientId?: string; // required for staff, ignored for patient callers
}
