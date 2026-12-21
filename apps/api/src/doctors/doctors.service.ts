import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { AuditService } from '../audit/audit.service';
import { StaffRole } from '@prisma/client';
import argon2 from 'argon2';
import { CreateDoctorDto } from '../staff/staff.dto';
import { CreateScheduleDto } from './doctors.dto';

@Injectable()
export class DoctorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: BranchScopeService,
    private readonly audit: AuditService,
  ) {}

  async list(principal: StaffPrincipal) {
    const doctors = await this.prisma.doctor.findMany({
      where: this.scope.isUnscoped(principal)
        ? {}
        : { branches: { some: { branchId: { in: principal.branchIds } } } },
      include: { user: true, branches: true },
      orderBy: { createdAt: 'asc' },
    });
    return doctors.map((d) => ({
      id: d.userId,
      fullName: d.user.fullName,
      phone: d.user.phone,
      specialty: d.specialty,
      slotMinutes: d.slotMinutes,
      active: d.user.active,
      branchIds: d.branches.map((b) => b.branchId),
    }));
  }

  async create(principal: StaffPrincipal, dto: CreateDoctorDto) {
    if (!this.scope.isUnscoped(principal)) {
      for (const b of dto.branchIds) this.scope.assertCanAccessBranch(principal, b);
    }
    const branches = await this.prisma.branch.findMany({ where: { id: { in: dto.branchIds } } });
    if (branches.length !== dto.branchIds.length) {
      throw new NotFoundException({ error: { code: 'not_found', message: 'Unknown branch id' } });
    }
    const existing = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (existing) {
      throw new ForbiddenException({ error: { code: 'conflict', message: 'Phone already registered' } });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          fullName: dto.fullName,
          phone: dto.phone,
          email: dto.email,
          passwordHash: await argon2.hash(dto.password),
          role: StaffRole.DOCTOR,
        },
      });
      const doctor = await tx.doctor.create({
        data: { userId: user.id, specialty: dto.specialty, slotMinutes: dto.slotMinutes ?? 15 },
      });
      await tx.staffAssignment.createMany({
        data: dto.branchIds.map((branchId) => ({ userId: user.id, branchId })),
      });
      // DoctorBranch is the canonical doctor↔branch membership (per-branch fee);
      // StaffAssignment keeps login/role scoping consistent for all staff.
      await tx.doctorBranch.createMany({
        data: dto.branchIds.map((branchId) => ({
          doctorId: doctor.id,
          branchId,
          consultationFee: 0,
        })),
      });
      return { user, doctor };
    });

    await this.audit.append({
      action: 'doctor.create',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'doctor',
      entityId: result.user.id,
      after: { branchIds: dto.branchIds, slotMinutes: dto.slotMinutes ?? 15 },
    });
    return {
      id: result.user.id,
      fullName: result.user.fullName,
      phone: result.user.phone,
      specialty: result.doctor.specialty,
      slotMinutes: result.doctor.slotMinutes,
      branchIds: dto.branchIds,
    };
  }

  async addSchedule(principal: StaffPrincipal, doctorUserId: string, dto: CreateScheduleDto) {
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: doctorUserId },
      include: { branches: true },
    });
    if (!doctor) throw new NotFoundException({ error: { code: 'not_found', message: 'Doctor not found' } });
    const inBranch = doctor.branches.some((b) => b.branchId === dto.branchId);
    if (!inBranch) {
      throw new NotFoundException({ error: { code: 'not_found', message: 'Doctor not in that branch' } });
    }
    // Branch admins may only schedule at their own branches.
    this.scope.assertCanAccessBranch(principal, dto.branchId);

    const schedule = await this.prisma.doctorSchedule.create({
      data: {
        doctorId: doctor.id,
        branchId: dto.branchId,
        weekday: dto.weekday,
        start: dto.start,
        end: dto.end,
      },
    });
    await this.audit.append({
      action: 'schedule.create',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'doctor_schedule',
      entityId: schedule.id,
      branchId: dto.branchId,
      after: { doctorUserId, weekday: dto.weekday, start: dto.start, end: dto.end },
    });
    return schedule;
  }

  /** Doctors may view their own schedules (matrix: "view own"). */
  async ownSchedules(doctorUserId: string) {
    const doctor = await this.prisma.doctor.findUnique({ where: { userId: doctorUserId } });
    if (!doctor) throw new NotFoundException({ error: { code: 'not_found', message: 'Not a doctor' } });
    return this.prisma.doctorSchedule.findMany({
      where: { doctorId: doctor.id },
      include: { branch: { select: { id: true, name: true } } },
      orderBy: { weekday: 'asc' },
    });
  }
}
