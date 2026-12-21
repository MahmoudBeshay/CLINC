import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { StaffRole } from '@prisma/client';

/**
 * Accepts EITHER portal token type on one endpoint (docs/06-api-design.md:
 * availability is "staff + PAT"). Sets req.user to the matching principal.
 * Each token still carries exactly one `type` claim, so a staff token can
 * never be used as a patient and vice versa on typed endpoints.
 */
@Injectable()
export class PortalJwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw this.unauthorized();

    let claims: { sub: string; type: string; role?: string; branchIds?: string[] };
    try {
      claims = await this.jwt.verifyAsync(header.slice(7), {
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
      return true;
    }
    if (claims.type === 'patient') {
      req.user = { type: 'patient' as const, userId: claims.sub };
      return true;
    }
    throw this.unauthorized();
  }

  private unauthorized() {
    return new UnauthorizedException({
      error: { code: 'unauthorized', message: 'Missing or invalid token' },
    });
  }
}
