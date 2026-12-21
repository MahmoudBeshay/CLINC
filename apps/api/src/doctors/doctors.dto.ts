import { IsInt, IsString, Matches, Max, Min, IsUUID } from 'class-validator';

export class CreateScheduleDto {
  @IsString()
  @IsUUID()
  branchId!: string;

  /** 0=Sun … 6=Sat */
  @IsInt()
  @Min(0)
  @Max(6)
  weekday!: number;

  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  start!: string;

  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  end!: string;
}
