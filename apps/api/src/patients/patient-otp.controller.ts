import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { IsOptional, IsString, Matches } from 'class-validator';
import { PatientJwtGuard } from './patient-jwt.guard';
import { PatientOtpService } from './patient-otp.service';

export class RequestOtpDto {
  @IsString()
  @Matches(/^\+\d{8,15}$/, { message: 'phone must be E.164, e.g. +201001234567' })
  phone!: string;
}

export class VerifyOtpDto {
  @IsString()
  @Matches(/^\+\d{8,15}$/, { message: 'phone must be E.164, e.g. +201001234567' })
  phone!: string;

  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;

  @IsOptional()
  @IsString()
  fullNameAr?: string;
}

/**
 * Patient auth (docs/06-api-design.md): POST /auth/patient/otp/request,
 * POST /auth/patient/otp/verify, GET /me/patient.
 */
@Controller()
export class PatientOtpController {
  constructor(private readonly otp: PatientOtpService) {}

  @Post('auth/patient/otp/request')
  @HttpCode(200)
  async request(@Body() dto: RequestOtpDto, @Req() req: { ip?: string }) {
    await this.otp.requestOtp(dto.phone, req.ip);
    return { data: { sent: true } };
  }

  @Post('auth/patient/otp/verify')
  async verify(@Body() dto: VerifyOtpDto, @Req() req: { ip?: string }) {
    return { data: await this.otp.verify(dto.phone, dto.code, dto.fullNameAr, req.ip) };
  }
}

@Controller('me')
@UseGuards(PatientJwtGuard)
export class PatientMeController {
  constructor(private readonly otp: PatientOtpService) {}

  @Get('patient')
  async me(@Req() req: { user: { type: 'patient'; userId: string } }) {
    return { data: await this.otp.myProfile(req.user.userId) };
  }
}
