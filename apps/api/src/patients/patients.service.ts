import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { CreatePatientDto, UpdatePatientDto } from './patients.dto';

/**
 * Patients (docs/01-prd.md F1): global records — no branch_id. Staff access
 * is scoped by creator branch + appointments (BranchScopeService choke point).
 * Every read of a record by staff is audited (AGENTS §D).
 */
@Injectable()
export class PatientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scope: BranchScopeService,
  ) {}

  async search(principal: StaffPrincipal, opts: { search?: string; branch?: string; page?: number; perPage?: number }) {
    if (opts.branch) this.scope.assertCanAccessBranch(principal, opts.branch);

    const where: Prisma.PatientWhereInput = { active: true };
    const visible = this.scope.visibleBranchIds(principal);
    const text = opts.search ? textOr(opts.search) : undefined;
    if (visible !== 'all') {
      const creator: Prisma.PatientWhereInput = { createdByBranchId: { in: visible } };
      const booked: Prisma.PatientWhereInput = { appointments: { some: { branchId: { in: visible } } } };
      where.OR = text
        ? [{ AND: [creator, { OR: text }] }, { AND: [booked, { OR: text }] }]
        : [creator, booked];
    } else if (text) {
      where.OR = text;
    }
    if (opts.branch) {
      where.appointments = { some: { branchId: opts.branch } };
    }

    const page = Math.max(1, opts.page ?? 1);
    const perPage = Math.min(100, Math.max(1, opts.perPage ?? 20));
    const [rows, total] = await Promise.all([
      this.prisma.patient.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.patient.count({ where }),
    ]);
    return { data: rows, meta: { page, total } };
  }

  async create(principal: StaffPrincipal, dto: CreatePatientDto) {
    const createdByBranchId = principal.branchIds[0] ?? null;
    const duplicates = await this.findDuplicates(dto);

    let patient;
    try {
      patient = await this.prisma.patient.create({
        data: {
          fullNameAr: dto.fullNameAr,
          fullNameEn: dto.fullNameEn,
          dob: dto.dob ? new Date(dto.dob) : undefined,
          gender: dto.gender,
          mobile: dto.mobile,
          nationalId: dto.nationalId,
          address: dto.address,
          bloodType: dto.bloodType,
          allergies: dto.allergies,
          notes: dto.notes,
          createdByBranchId,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException({
          error: { code: 'patient_phone_taken', message: 'A patient with this mobile exists.' },
        });
      }
      throw e;
    }
    await this.audit.append({
      action: 'patient_create',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'patient',
      entityId: patient.id,
      branchId: createdByBranchId,
      after: { mobile: patient.mobile, fullNameAr: patient.fullNameAr },
    });
    return { patient, duplicates };
  }

  async get(principal: StaffPrincipal, id: string, ip?: string) {
    const patient = await this.prisma.patient.findUnique({ where: { id } });
    if (!patient) throw this.notFound();
    await this.assertPatientVisible(principal, patient.id);

    await this.audit.append({
      action: 'patient_view',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'patient',
      entityId: id,
      branchId: principal.branchIds[0] ?? null,
      ip,
    });
    return patient;
  }

  async update(principal: StaffPrincipal, id: string, dto: UpdatePatientDto) {
    const before = await this.prisma.patient.findUnique({ where: { id } });
    if (!before) throw this.notFound();
    await this.assertPatientVisible(principal, id);

    const after = await this.prisma.patient.update({
      where: { id },
      data: {
        fullNameAr: dto.fullNameAr,
        fullNameEn: dto.fullNameEn,
        dob: dto.dob !== undefined ? (dto.dob ? new Date(dto.dob) : null) : undefined,
        gender: dto.gender,
        nationalId: dto.nationalId,
        address: dto.address,
        bloodType: dto.bloodType,
        allergies: dto.allergies,
        notes: dto.notes,
        active: dto.active,
        deactivatedAt: dto.active === false ? new Date() : undefined,
      },
    });

    await this.audit.append({
      action: 'patient_update',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'patient',
      entityId: id,
      branchId: principal.branchIds[0] ?? null,
      before: pickAudited(before),
      after: pickAudited(after),
    });
    return after;
  }

  // ---------- internals ----------

  private async findDuplicates(dto: CreatePatientDto) {
    const phone = await this.prisma.patient.findMany({
      where: { mobile: dto.mobile, active: true },
      take: 5,
    });
    const nameDob = dto.dob
      ? await this.prisma.patient.findMany({
          where: { fullNameAr: dto.fullNameAr, dob: new Date(dto.dob), active: true },
          take: 5,
        })
      : [];
    const brief = (p: { id: string; fullNameAr: string; mobile: string }) => ({
      id: p.id,
      fullNameAr: p.fullNameAr,
      mobile: p.mobile,
    });
    return { phone: phone.map(brief), nameDob: nameDob.map(brief) };
  }

  /**
   * Global patients are visible to a branch when the branch created them or
   * has an appointment with them (plan ruling: creator-branch visibility is
   * permanent — a created patient stays findable for follow-up).
   */
  private async assertPatientVisible(principal: StaffPrincipal, patientId: string): Promise<void> {
    if (this.scope.isUnscoped(principal)) return;
    const visible = principal.branchIds;
    const row = await this.prisma.patient.findUnique({
      where: { id: patientId },
      select: {
        createdByBranchId: true,
        appointments: { where: { branchId: { in: visible } }, take: 1, select: { id: true } },
      },
    });
    if (!row) throw this.notFound();
    if (row.createdByBranchId && !visible.includes(row.createdByBranchId) && row.appointments.length === 0) {
      throw this.notFound();
    }
  }

  private notFound() {
    return new NotFoundException({ error: { code: 'patient_not_found', message: 'Not found' } });
  }
}

const textOr = (q: string): Prisma.PatientWhereInput[] => [
  { mobile: { contains: q } },
  { fullNameAr: { contains: q } },
  { fullNameEn: { contains: q, mode: 'insensitive' } },
];
const pickAudited = (p: {
  fullNameAr: string;
  fullNameEn: string | null;
  mobile: string;
  bloodType: string | null;
  allergies: string | null;
  active: boolean;
}) => ({
  fullNameAr: p.fullNameAr,
  fullNameEn: p.fullNameEn,
  mobile: p.mobile,
  bloodType: p.bloodType,
  allergies: p.allergies,
  active: p.active,
});
