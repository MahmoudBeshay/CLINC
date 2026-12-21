import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { AuditService } from '../audit/audit.service';
import { CreateBranchDto, UpdateBranchDto } from './branches.dto';

@Injectable()
export class BranchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: BranchScopeService,
    private readonly audit: AuditService,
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

  async create(principal: StaffPrincipal, dto: CreateBranchDto) {
    const branch = await this.prisma.branch.create({
      data: { name: dto.name, address: dto.address, phone: dto.phone, taxRate: dto.taxRate ?? 0 },
    });
    await this.audit.append({
      action: 'branch.create',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'branch',
      entityId: branch.id,
      after: { name: branch.name },
    });
    return branch;
  }

  async update(principal: StaffPrincipal, branchId: string, dto: UpdateBranchDto) {
    const before = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!before) throw new NotFoundException({ error: { code: 'not_found', message: 'Branch not found' } });
    const branch = await this.prisma.branch.update({
      where: { id: branchId },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.address !== undefined ? { address: dto.address } : {}),
        ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
        ...(dto.taxRate !== undefined ? { taxRate: dto.taxRate } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
      },
    });
    await this.audit.append({
      action: 'branch.update',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'branch',
      entityId: branch.id,
      before: { name: before.name, active: before.active },
      after: { name: branch.name, active: branch.active },
    });
    return branch;
  }
}
