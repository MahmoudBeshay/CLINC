import { SetMetadata } from '@nestjs/common';
import { StaffRole } from '@prisma/client';

export const ROLES_KEY = 'rbac:roles';

/**
 * Restricts a route to the given staff roles. Used together with StaffJwtGuard:
 *   @UseGuards(StaffJwtGuard, RolesGuard)
 *   @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
 * Routes without this metadata are open to any authenticated staff member.
 */
export const Roles = (...roles: StaffRole[]) => SetMetadata(ROLES_KEY, roles);
