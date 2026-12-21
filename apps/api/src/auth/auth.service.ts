import { HttpException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import argon2 from 'argon2';
import { authenticator } from 'otplib';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ErrorCode } from '@cms/shared';
import { FailureRateLimiter } from './rate-limiter';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  user: { id: string; fullName: string; role: string; branchIds: string[] };
}

@Injectable()
export class AuthService {
  /** 5 failed logins / minute / phone (docs/07-threat-model.md T8/T9). Success resets. */
  private readonly loginLimiter = new FailureRateLimiter(5, 60_000);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService
  ) {}

  async login(
    phone: string,
    password: string,
    totpCode?: string,
    ip?: string
  ): Promise<LoginResult> {
    if (this.loginLimiter.isBlocked(phone)) {
      await this.audit.append({
        action: 'auth.login.rate_limited',
        entityType: 'user',
        ip,
      });
      throw this.rateLimited();
    }

    const user = await this.prisma.user.findUnique({ where: { phone } });
    // Same error for unknown phone and wrong password: no user enumeration.
    if (
      !user ||
      user.active === false ||
      !user.passwordHash ||
      !(await argon2Verify(user.passwordHash, password))
    ) {
      this.loginLimiter.recordFailure(phone);
      await this.audit.append({
        action: 'auth.login.failed',
        actorId: user?.id ?? null,
        branchId: user ? (await this.firstBranchId(user.id)) : null,
        entityType: 'user',
        ip,
      });
      throw this.unauthorized();
    }

    if (user.totpEnabled) {
      if (!totpCode) {
        this.loginLimiter.recordFailure(phone);
        throw this.totpRequired();
      }
      if (!user.totpSecret || authenticator.checkDelta(totpCode, user.totpSecret) === null) {
        this.loginLimiter.recordFailure(phone);
        await this.audit.append({
          action: 'auth.login.totp_failed',
          actorId: user.id,
          branchId: await this.firstBranchId(user.id),
          entityType: 'user',
          ip,
        });
        throw this.unauthorized();
      }
    }

    this.loginLimiter.reset(phone);

    const branchIds = (
      await this.prisma.staffAssignment.findMany({ where: { userId: user.id } })
    ).map((a) => a.branchId);
    const accessToken = await this.signAccessToken(user.id, user.role as string, branchIds);
    const refreshToken = await this.issueRefreshToken(user.id);

    await this.audit.append({
      action: 'auth.login.success',
      actorId: user.id,
      actorRole: user.role ?? null,
      branchId: branchIds[0] ?? null,
      entityType: 'user',
      entityId: user.id,
      ip,
    });

    return {
      accessToken,
      refreshToken,
      user: { id: user.id, fullName: user.fullName, role: user.role as string, branchIds },
    };
  }

  /**
   * Rotate a refresh token. Single-use: the presented token is marked replaced.
   * Presenting an already-replaced/revoked token = theft signal: revoke the family.
   */
  async refresh(refreshToken: string, ip?: string): Promise<LoginResult> {
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(refreshToken) },
    });
    if (!stored) throw this.unauthorized();

    if (stored.revokedAt) {
      // Reuse of a dead token: kill the whole family.
      await this.prisma.refreshToken.updateMany({
        where: { familyId: stored.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit.append({
        action: 'auth.refresh.reuse_detected',
        actorId: stored.userId,
        entityType: 'refresh_token',
        ip,
      });
      throw this.unauthorized();
    }
    if (stored.expiresAt < new Date()) throw this.unauthorized();

    const user = await this.prisma.user.findUnique({ where: { id: stored.userId } });
    if (!user || !user.active) throw this.unauthorized();

    const branchIds = (
      await this.prisma.staffAssignment.findMany({ where: { userId: user.id } })
    ).map((a) => a.branchId);

    const newToken = this.randomToken();
    const days = this.config.get<number>('JWT_REFRESH_TTL_DAYS') ?? 7;
    const prev = await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date(), replacedBy: sha256(newToken) },
    });
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(newToken),
        familyId: stored.familyId,
        expiresAt: new Date(Date.now() + days * 86_400_000),
        createdAt: prev.createdAt,
      },
    });

    const accessToken = await this.signAccessToken(user.id, user.role as string, branchIds);
    return {
      accessToken,
      refreshToken: newToken,
      user: { id: user.id, fullName: user.fullName, role: user.role as string, branchIds },
    };
  }

  async logout(refreshToken: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: sha256(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async enableTotp(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    const secret = authenticator.generateSecret(20);
    await this.prisma.user.update({ where: { id: userId }, data: { totpSecret: secret } });
    const otpauthUrl = authenticator.keyuri(userId, 'CMS Clinic', secret);
    await this.audit.append({ action: 'auth.totp.enabled', actorId: userId, entityType: 'user' });
    return { secret, otpauthUrl };
  }

  async verifyTotp(userId: string, code: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.totpSecret || authenticator.checkDelta(code, user.totpSecret) === null) {
      throw this.unauthorized();
    }
    await this.prisma.user.update({ where: { id: userId }, data: { totpEnabled: true } });
    await this.audit.append({ action: 'auth.totp.verified', actorId: userId, entityType: 'user' });
  }

  // ---------- internals ----------

  /** Branch attribution for audit rows (first assignment; null for unassigned users). */
  private async firstBranchId(userId: string): Promise<string | null> {
    const a = await this.prisma.staffAssignment.findFirst({ where: { userId } });
    return a?.branchId ?? null;
  }

  private async signAccessToken(
    userId: string,
    role: string,
    branchIds: string[]
  ): Promise<string> {
    return this.jwt.signAsync({ sub: userId, type: 'staff', role, branchIds });
  }

  private randomToken(): string {
    return crypto.randomBytes(48).toString('hex');
  }

  private async issueRefreshToken(userId: string): Promise<string> {
    const token = this.randomToken();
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

  private unauthorized() {
    return new UnauthorizedException({
      error: { code: ErrorCode.Unauthorized, message: 'Invalid credentials' },
    });
  }

  private totpRequired() {
    return new UnauthorizedException({
      error: { code: 'totp_required', message: 'TOTP code required' },
    });
  }

  private rateLimited() {
    return new HttpException(
      {
        error: {
          code: ErrorCode.RateLimited,
          message: 'Too many attempts. Try again in a minute.',
        },
      },
      429
    );
  }
}

// argon2.verify is async; keep the call site tidy and explicit.
async function argon2Verify(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}
