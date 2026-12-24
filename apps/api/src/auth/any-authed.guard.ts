import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { StaffRole } from '@prisma/client';

interface AnyAccessClaims {
  sub: string;
  type: string;
  role?: string;
  branchIds?: string[];
}

/**
 * Any-authenticated guard (Phase 3, Task 11): for the small number of
 * endpoints that serve BOTH portal types — /me/notifications. Verifies the
 * JWT access token once; the `type` claim decides which principal shape is
 * attached to the request (staff principal or patient principal). Anything
 * else is 401 unauthorized. No RBAC: routes under this guard only ever read
 * the caller's own rows.
 */
@Injectable()
export class AnyAuthedGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw this.unauthorized();

    let claims: AnyAccessClaims;
    try {
      claims = await this.jwt.verifyAsync<AnyAccessClaims>(header.slice(7), {
        secret: this.config.getOrThrow('JWT_ACCESS_SECRET'),
      });
    } catch {
      throw this.unauthorized();
    }

    if (claims.type === 'staff') {
      req.user = {
        type: 'staff' as const,
        userId: claims.sub,
        role: claims.role as StaffRole,
        branchIds: claims.branchIds ?? [],
      };
    } else if (claims.type === 'patient') {
      req.user = { type: 'patient' as const, userId: claims.sub };
    } else {
      throw this.unauthorized();
    }
    return true;
  }

  private unauthorized() {
    return new UnauthorizedException({
      error: { code: 'unauthorized', message: 'Missing or invalid token' },
    });
  }
}
