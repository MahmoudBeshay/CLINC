import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import { Inject } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SMS_SENDER, SmsSender } from '../notifications/sms.sender';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export interface PatientProfile {
  id: string;
  fullNameAr: string;
  fullNameEn: string | null;
  dob: Date | null;
  gender: string | null;
  mobile: string;
  nationalId: string | null;
  address: string | null;
  bloodType: string | null;
  allergies: string | null;
  active: boolean;
}

export interface OtpVerifyResult {
  access: string;
  refresh: string;
  patient: PatientProfile;
}

/**
 * Patient phone + SMS OTP (docs/01-prd.md F9, ADR-0005: same JWT pair with a
 * `type:'patient'` claim). Codes are 6 digits, stored ONLY as sha256, expire
 * in 5 minutes, max 5 verify attempts per code. Identity is created lazily
 * on first successful verify (docs/03-workflows.md W2).
 */
@Injectable()
export class PatientOtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
  ) {}

  async requestOtp(phone: string, ip?: string): Promise<void> {
    // Rate limit (docs/07-threat-model.md T8): 5/min + 15/hour per phone,
    // persisted via otp_code rows (one row per request) so the limits hold
    // across restarts and future extra api instances — not just one process.
    const now = Date.now();
    const [inLastMinute, inLastHour] = await Promise.all([
      this.prisma.otpCode.count({
        where: { phone, createdAt: { gte: new Date(now - 60_000) } },
      }),
      this.prisma.otpCode.count({
        where: { phone, createdAt: { gte: new Date(now - 3_600_000) } },
      }),
    ]);
    if (inLastMinute >= 5 || inLastHour >= 15) {
      throw new HttpException(
        { error: { code: 'otp_rate_limited', message: 'Too many codes requested. Try again later.' } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // Audit the request itself (phone in `after`: unauthenticated event, and
    // audit_log is the restricted forensic store — pino redacts phone by design).
    await this.audit.append({
      action: 'patient_otp_login.request',
      actorId: null,
      entityType: 'user',
      after: { phone },
      ip,
    });

    // Dev convenience only: a fixed, known code when DEV_OTP is set AND we are
    // not in production. Production OTPs are always random (no logs, no outbox).
    const devOtp = this.config.get<string>('DEV_OTP');
    const code =
      devOtp && this.config.get<string>('NODE_ENV') !== 'production' && /^\d{6}$/.test(devOtp)
        ? devOtp
        : crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.prisma.otpCode.create({
      data: {
        phone,
        codeHash: sha256(code),
        purpose: 'login',
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });
    const sent = await this.sms.send(phone, `Your CMS Clinic login code: ${code}`);
    if (!sent) {
      throw new HttpException(
        { error: { code: 'otp_send_failed', message: 'Could not send the code. Try again.' } },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  async verify(phone: string, code: string, fullNameAr?: string, ip?: string): Promise<OtpVerifyResult> {
    const staffUser = await this.prisma.user.findUnique({ where: { phone } });
    if (staffUser?.role) {
      throw new BadRequestException({
        error: { code: 'not_a_patient', message: 'This number is a staff account.' },
      });
    }

    const row = await this.prisma.otpCode.findFirst({
      where: { phone, purpose: 'login', consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!row || row.expiresAt < new Date() || row.attempts >= 5 || row.codeHash !== sha256(code)) {
      if (row && row.expiresAt >= new Date() && row.attempts < 5) {
        await this.prisma.otpCode.update({
          where: { id: row.id },
          data: { attempts: { increment: 1 } },
        });
      }
      await this.audit.append({
        action: 'patient_otp_login.failed',
        actorId: staffUser?.id ?? null,
        entityType: 'user',
        after: { phone },
        ip,
      });
      throw new UnauthorizedException({
        error: { code: 'otp_invalid', message: 'Invalid or expired code.' },
      });
    }
    await this.prisma.otpCode.update({ where: { id: row.id }, data: { consumedAt: new Date() } });

    const user = await this.resolveIdentity(phone, fullNameAr);
    const patient = (await this.prisma.patient.findUnique({ where: { userId: user.id } }))!;

    const access = await this.jwt.signAsync({ sub: user.id, type: 'patient' });
    const refresh = await this.issueRefreshToken(user.id);

    await this.audit.append({
      action: 'patient_otp_login.success',
      actorId: user.id,
      entityType: 'user',
      entityId: user.id,
      ip,
    });

    return { access, refresh, patient: this.profile(patient) };
  }

  async myProfile(userId: string): Promise<PatientProfile> {
    const patient = await this.prisma.patient.findUnique({ where: { userId } });
    if (!patient) {
      throw new UnauthorizedException({
        error: { code: 'otp_invalid', message: 'No patient record for this account.' },
      });
    }
    return this.profile(patient);
  }

  // ---------- internals ----------

  /** W2: portal account is created lazily on first successful OTP login. */
  private async resolveIdentity(phone: string, fullNameAr?: string) {
    const existing = await this.prisma.user.findUnique({ where: { phone } });
    const name = fullNameAr?.trim() || existing?.fullName || phone;

    if (existing) {
      const user =
        existing.isPatientAccount && existing.role === null
          ? existing
          : await this.prisma.user.update({
              where: { id: existing.id },
              data: { isPatientAccount: true },
            });
      const hasPatient = await this.prisma.patient.findUnique({ where: { userId: user.id } });
      if (!hasPatient) {
        await this.prisma.patient.create({
          data: { userId: user.id, fullNameAr: name, mobile: phone },
        });
      }
      return user;
    }

    // P2002 regression: a staff-registered patient (POST /patients) has a
    // patient row with userId null and a unique mobile. Link the new portal
    // account to THAT row instead of creating a second one — the duplicate
    // used to violate patient.mobile and 500 the verify. The name the staff
    // recorded is canonical for the portal account.
    const existingPatient = await this.prisma.patient.findUnique({ where: { mobile: phone } });
    if (existingPatient) {
      const user = await this.prisma.user.create({
        data: { fullName: existingPatient.fullNameAr, phone, isPatientAccount: true },
      });
      await this.prisma.patient.update({
        where: { id: existingPatient.id },
        data: { userId: user.id },
      });
      return user;
    }

    const user = await this.prisma.user.create({
      data: { fullName: name, phone, isPatientAccount: true },
    });
    await this.prisma.patient.create({
      data: { userId: user.id, fullNameAr: name, mobile: phone },
    });
    return user;
  }

  private async issueRefreshToken(userId: string): Promise<string> {
    const token = crypto.randomBytes(48).toString('hex');
    const days = this.config.get<number>('JWT_REFRESH_TTL_DAYS') ?? 7;
    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: sha256(token),
        familyId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + days * 86_400_000),
      },
    });
    return token;
  }

  private profile(p: {
    id: string;
    fullNameAr: string;
    fullNameEn: string | null;
    dob: Date | null;
    gender: string | null;
    mobile: string;
    nationalId: string | null;
    address: string | null;
    bloodType: string | null;
    allergies: string | null;
    active: boolean;
  }): PatientProfile {
    return {
      id: p.id,
      fullNameAr: p.fullNameAr,
      fullNameEn: p.fullNameEn,
      dob: p.dob,
      gender: p.gender,
      mobile: p.mobile,
      nationalId: p.nationalId,
      address: p.address,
      bloodType: p.bloodType,
      allergies: p.allergies,
      active: p.active,
    };
  }
}
