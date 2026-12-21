import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { StaffRole } from '@prisma/client';

export interface AccessClaims {
  sub: string;
  type: 'staff';
  role: string;
  branchIds: string[];
}

/**
 * Validates the JWT access token and attaches the staff principal to the request.
 * Patient-typed tokens are rejected here by construction: patient endpoints use the
 * same guard but check `type === 'patient'` via PatientJwtGuard (Phase 1).
 */
@Injectable()
export class StaffJwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw this.unauthorized();

    let claims: AccessClaims;
    try {
      claims = await this.jwt.verifyAsync<AccessClaims>(header.slice(7), {
        secret: this.config.getOrThrow('JWT_ACCESS_SECRET'),
      });
    } catch {
      throw this.unauthorized();
    }
    if (claims.type !== 'staff') throw this.unauthorized();

    req.user = {
      type: 'staff' as const,
      userId: claims.sub,
      role: claims.role as StaffRole,
      branchIds: claims.branchIds,
    };
    return true;
  }

  private unauthorized() {
    return new UnauthorizedException({
      error: { code: 'unauthorized', message: 'Missing or invalid token' },
    });
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?:
        | {
            type: 'staff';
            userId: string;
            role: StaffRole;
            branchIds: string[];
          }
        | { type: 'patient'; userId: string };
    }
  }
}
