import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';

export interface PatientClaims {
  sub: string;
  type: 'patient';
}

/**
 * Patient portal guard (T6): verifies the access JWT and requires
 * `type === 'patient'` — staff tokens are rejected by construction, and
 * StaffJwtGuard rejects patient tokens (checked there too).
 */
@Injectable()
export class PatientJwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw this.unauthorized();

    let claims: PatientClaims;
    try {
      claims = await this.jwt.verifyAsync<PatientClaims>(header.slice(7), {
        secret: this.config.getOrThrow('JWT_ACCESS_SECRET'),
      });
    } catch {
      throw this.unauthorized();
    }
    if (claims.type !== 'patient') throw this.unauthorized();

    req.user = { type: 'patient' as const, userId: claims.sub };
    return true;
  }

  private unauthorized() {
    return new UnauthorizedException({
      error: { code: 'unauthorized', message: 'Missing or invalid token' },
    });
  }
}
