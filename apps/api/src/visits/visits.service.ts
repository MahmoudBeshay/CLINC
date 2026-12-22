import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, StaffRole, VisitStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { ClinicalNoteDto, DiagnosisDto, OpenWalkInVisitDto, VisitDetailDto, VisitDto, Vitals } from './visits.dto';

/**
 * Open visits (Phase 2, Task 2). Check-in opens visits via
 * AppointmentsService.changeStatus (same transaction); this service owns the
 * walk-in entry point and the clinical read (GET) with its RBAC + audit.
 */
@Injectable()
export class VisitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scope: BranchScopeService,
  ) {}

  /**
   * Walk-in (docs/06 Phase 2): opens an EMPTY visit (appointmentId null).
   * Rules: patient active; doctor staff-assigned to the target branch;
   * target branch inside the caller's visible branches; DOCTOR may only
   * pick themselves. Audited visit.open with walk_in: true.
   */
  async openWalkIn(principal: StaffPrincipal, dto: OpenWalkInVisitDto): Promise<VisitDto> {
    const patient = await this.prisma.patient.findUnique({ where: { id: dto.patientId } });
    if (!patient) throw this.notFound('patient_not_found', 'Patient not found');
    if (!patient.active) {
      throw new UnprocessableEntityException({
        error: { code: 'patient_inactive', message: 'Patient is deactivated' },
      });
    }

    const doctor = await this.prisma.doctor.findUnique({ where: { userId: dto.doctorId } });
    if (!doctor) throw this.notFound('doctor_not_found', 'Doctor not found');

    const assignment = await this.prisma.staffAssignment.findFirst({
      where: { userId: doctor.userId, branchId: dto.branchId },
    });
    if (!assignment) throw this.notFound('doctor_not_in_branch', 'Doctor is not assigned to this branch');

    const visible = this.scope.visibleBranchIds(principal);
    if (visible !== 'all' && !visible.includes(dto.branchId)) {
      throw new ForbiddenException({
        error: { code: 'branch_forbidden', message: 'Branch is outside your scope' },
      });
    }

    if (principal.role === StaffRole.DOCTOR && doctor.userId !== principal.userId) {
      throw new ForbiddenException({
        error: { code: 'forbidden', message: 'Doctors may only open visits for themselves' },
      });
    }

    const visit = await this.prisma.visit.create({
      data: {
        branchId: dto.branchId,
        patientId: patient.id,
        doctorId: doctor.id,
        status: VisitStatus.IN_PROGRESS,
        startedAt: new Date(),
      },
    });

    await this.audit.append({
      action: 'visit.open',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visit.id,
      branchId: dto.branchId,
      after: { walk_in: true, patientId: patient.id, doctorId: doctor.id },
    });

    return toVisitDto(visit);
  }

  /**
   * Clinical read (GET /visits/{id}): DOC own visits only, BA branch-scoped,
   * SA unrestricted. Cross-scope reads are 404 visit_not_found (no existence
   * leak) and every read writes an audit visit.view row.
   */
  async get(visitId: string, principal: StaffPrincipal): Promise<VisitDetailDto> {
    const visit = await this.prisma.visit.findUnique({
      where: { id: visitId },
      include: {
        patient: {
          select: {
            id: true,
            fullNameAr: true,
            fullNameEn: true,
            mobile: true,
            dob: true,
            gender: true,
            bloodType: true,
            allergies: true,
          },
        },
        diagnoses: true,
        clinicalNotes: true,
      },
    });
    if (!visit) throw this.notFound('visit_not_found', 'Visit not found');
    if (principal.role === StaffRole.DOCTOR) {
      // visit.doctorId is the Doctor row id; the principal carries the user id.
      const self = await this.prisma.doctor.findUnique({ where: { userId: principal.userId } });
      if (!self || visit.doctorId !== self.id) {
        throw this.notFound('visit_not_found', 'Visit not found');
      }
    }
    const visible = this.scope.visibleBranchIds(principal);
    if (visible !== 'all' && !visible.includes(visit.branchId)) {
      throw this.notFound('visit_not_found', 'Visit not found');
    }

    await this.audit.append({
      action: 'visit.view',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visit.id,
      branchId: visit.branchId,
    });

    return {
      ...toVisitDto(visit),
      patient: visit.patient,
      vitals: mapVitals(visit.vitals),
      diagnoses: visit.diagnoses.map((d): DiagnosisDto => ({
        id: d.id,
        text: d.text,
        icd10Code: d.icd10Code,
        isPrimary: d.isPrimary,
        createdAt: d.createdAt,
      })),
      notes: visit.clinicalNotes.map((n): ClinicalNoteDto => ({
        id: n.id,
        type: n.type,
        body: n.body,
        authorId: n.authorId,
        createdAt: n.createdAt,
      })),
    };
  }

  private notFound(code: string, message: string) {
    return new NotFoundException({ error: { code, message } });
  }
}

function toVisitDto(v: {
  id: string;
  branchId: string;
  appointmentId: string | null;
  patientId: string;
  doctorId: string;
  status: VisitStatus;
  startedAt: Date;
  completedAt: Date | null;
}): VisitDto {
  return {
    id: v.id,
    branchId: v.branchId,
    appointmentId: v.appointmentId,
    patientId: v.patientId,
    doctorId: v.doctorId,
    status: v.status,
    startedAt: v.startedAt,
    completedAt: v.completedAt,
  };
}

/**
 * visit.vitals JSON (schema comment keys: temp/bpSys/bpDia/...) -> Vitals.
 * Also tolerates the DTO field names so the write task (PATCH /visits/{id})
 * can store either shape without breaking reads.
 */
function mapVitals(raw: Prisma.JsonValue | null): Vitals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const num = (x: unknown): number | undefined =>
    typeof x === 'number' && Number.isFinite(x) ? x : undefined;
  return {
    temperatureC: num(v.temp ?? v.temperatureC),
    bpSystolic: num(v.bpSys ?? v.bpSystolic),
    bpDiastolic: num(v.bpDia ?? v.bpDiastolic),
    heartRate: num(v.heartRate),
    weightKg: num(v.weightKg),
    heightCm: num(v.heightCm),
    spo2: num(v.spo2),
  };
}
