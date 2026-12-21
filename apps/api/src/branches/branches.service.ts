import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';

@Injectable()
export class BranchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: BranchScopeService,
  ) {}

  list(principal: StaffPrincipal) {
    const visible = this.scope.visibleBranchIds(principal);
    return this.prisma.branch.findMany({
      // Branch is the scope root itself: scope by its own id (no branchId column).
      where: { ...(visible === 'all' ? {} : { id: { in: visible } }), active: true },
      orderBy: { name: 'asc' },
    });
  }

  async get(principal: StaffPrincipal, branchId: string) {
    this.scope.assertCanAccessBranch(principal, branchId);
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw new NotFoundException({ error: { code: 'not_found', message: 'Branch not found' } });
    return branch;
  }
}
