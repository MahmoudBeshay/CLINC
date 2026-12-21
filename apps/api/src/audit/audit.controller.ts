import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { StaffRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditListQuery {
  action?: string;
  actorId?: string;
  branchId?: string;
  limit?: string;
}

/**
 * Audit log viewer (docs/02-roles-permissions.md: "View audit log" = super admin
 * all, branch admin own-branch events). Read-only: the DB role cannot modify
 * audit_log even if a future endpoint tried (see prisma/lockdown.mjs).
 */
@Controller('admin/audit-log')
@UseGuards(StaffJwtGuard, RolesGuard)
@Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
export class AuditController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: BranchScopeService,
  ) {}

  @Get()
  async list(
    @Query() query: AuditListQuery,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    const principal: StaffPrincipal = req.user;
    const limit = Math.min(Math.max(parseInt(query.limit ?? '50', 10) || 50, 1), 100);

    // Explicit branchId filter must stay inside the caller's scope:
    // scoped principals passing an out-of-branch id get zero rows, not a bypass.
    const branchIdWhere = query.branchId
      ? this.scope.isUnscoped(principal)
        ? { branchId: query.branchId }
        : { branchId: { in: principal.branchIds.includes(query.branchId) ? [query.branchId] : [] } }
      : {};

    const data = await this.prisma.auditLog.findMany({
      where: {
        ...this.scope.branchWhere(principal),
        ...branchIdWhere,
        ...(query.action ? { action: query.action } : {}),
        ...(query.actorId ? { actorId: query.actorId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return { data };
  }
}
