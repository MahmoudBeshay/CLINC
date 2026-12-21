import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { StaffRole } from '@prisma/client';
import { ROLES_KEY } from './roles.decorator';

/**
 * RBAC guard — runs after StaffJwtGuard (guard order follows the @UseGuards list).
 * No ROLES_KEY metadata => any authenticated staff may proceed (per-endpoint
 * data checks still apply). This is the API-layer enforcement required by
 * docs/02-roles-permissions.md; the UI is never the boundary.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<StaffRole[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required) return true;

    const req = context.switchToHttp().getRequest();
    const role: StaffRole | undefined = req.user?.role;
    if (!role || !required.includes(role)) {
      throw new ForbiddenException({ error: { code: 'forbidden', message: 'Insufficient role' } });
    }
    return true;
  }
}
