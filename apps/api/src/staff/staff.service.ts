import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { AuditService } from '../audit/audit.service';
import { StaffRole } from '@prisma/client';
import argon2 from 'argon2';
import { CreateStaffDto, UpdateStaffDto } from './staff.dto';

const ADMIN_ROLES: StaffRole[] = [StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN];

@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: BranchScopeService,
    private readonly audit: AuditService,
  ) {}

  async list(principal: StaffPrincipal) {
    const users = await this.prisma.user.findMany({
      where: {
        role: { not: null },
        ...(this.scope.isUnscoped(principal) ? {} : { staffAssignments: { some: { branchId: { in: principal.branchIds } } } }),
      },
      include: { staffAssignments: true },
      orderBy: { fullName: 'asc' },
    });
    return users.map((u) => ({
      id: u.id,
      fullName: u.fullName,
      phone: u.phone,
      role: u.role,
      active: u.active,
      branchIds: u.staffAssignments.map((a) => a.branchId),
    }));
  }

  async create(principal: StaffPrincipal, dto: CreateStaffDto) {
    // Branch admins manage staff in their branches only, and can never create
    // admins (privilege-escalation guard). Super admin is unrestricted.
    if (!this.scope.isUnscoped(principal)) {
      if (ADMIN_ROLES.includes(dto.role)) throw this.forbidden();
      for (const b of dto.branchIds) this.scope.assertCanAccessBranch(principal, b);
    }
    const branches = await this.prisma.branch.findMany({ where: { id: { in: dto.branchIds } } });
    if (branches.length !== dto.branchIds.length) {
      throw new NotFoundException({ error: { code: 'not_found', message: 'Unknown branch id' } });
    }
    const existing = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (existing) throw this.conflict();

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          fullName: dto.fullName,
          phone: dto.phone,
          email: dto.email,
          passwordHash: await argon2.hash(dto.password),
          role: dto.role,
        },
      });
      await tx.staffAssignment.createMany({
        data: dto.branchIds.map((branchId) => ({ userId: created.id, branchId })),
      });
      return created;
    });
    await this.audit.append({
      action: 'staff.create',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'user',
      entityId: user.id,
      after: { role: dto.role, branchIds: dto.branchIds },
    });
    return { id: user.id, fullName: user.fullName, phone: user.phone, role: user.role, branchIds: dto.branchIds };
  }

  async update(principal: StaffPrincipal, userId: string, dto: UpdateStaffDto) {
    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { staffAssignments: true },
    });
    if (!target || !target.role) throw new NotFoundException({ error: { code: 'not_found', message: 'Staff not found' } });

    if (!this.scope.isUnscoped(principal)) {
      const inMyBranch = target.staffAssignments.some((a) => principal.branchIds.includes(a.branchId));
      if (!inMyBranch) throw this.forbidden();
      // Branch admins cannot touch admins (deactivation or role change).
      if (ADMIN_ROLES.includes(target.role)) throw this.forbidden();
    }

    const before = { active: target.active, role: target.role };
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        ...(dto.role !== undefined ? { role: dto.role } : {}),
      },
    });
    await this.audit.append({
      action: dto.active === false ? 'staff.deactivate' : 'staff.update',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'user',
      entityId: userId,
      before,
      after: { active: updated.active, role: updated.role },
    });
    return { id: updated.id, fullName: updated.fullName, role: updated.role, active: updated.active };
  }

  private forbidden() {
    return new ForbiddenException({ error: { code: 'forbidden', message: 'Not allowed for your branch/role' } });
  }

  private conflict() {
    return new ConflictException({ error: { code: 'conflict', message: 'Phone already registered' } });
  }
}
