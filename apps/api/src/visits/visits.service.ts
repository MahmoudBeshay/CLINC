import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ClinicalNoteType, Prisma, StaffRole, VisitStatus, AppointmentStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { BillingService } from '../billing/billing.service';
import {
  AddCorrectionDto,
  AddDiagnosisDto,
  AddNoteDto,
  ClinicalNoteDto,
  DiagnosisDto,
  OpenWalkInVisitDto,
  PrescriptionDto,
  RxLineDto,
  SavePrescriptionDto,
  VisitDetailDto,
  VisitDto,
  Vitals,
  VitalsDto,
} from './visits.dto';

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
    private readonly billing: BillingService,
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
    const visit = await this.prisma.visit.findUnique({ where: { id: visitId } });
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

    return this.detail(visitId);
  }

  /**
   * Shared guard for the visit-content mutations (vitals/notes/diagnoses):
   * visit exists (404) -> COMPLETED (409 visit_completed) -> authoring role:
   * SUPER_ADMIN passes, DOCTOR only own visits (else 403 visit_foreign),
   * any other role (BA/REC) 403 forbidden.
   */
  private async authorizeMutation(visitId: string, principal: StaffPrincipal) {
    const visit = await this.prisma.visit.findUnique({ where: { id: visitId } });
    if (!visit) throw this.notFound('visit_not_found', 'Visit not found');
    if (visit.status === VisitStatus.COMPLETED) {
      throw new ConflictException({
        error: { code: 'visit_completed', message: 'Visit is completed and locked' },
      });
    }
    if (principal.role === StaffRole.DOCTOR) {
      const self = await this.prisma.doctor.findUnique({ where: { userId: principal.userId } });
      if (!self || visit.doctorId !== self.id) {
        throw new ForbiddenException({
          error: { code: 'visit_foreign', message: 'You may only record content for your own visits' },
        });
      }
    } else if (principal.role !== StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException({
        error: { code: 'forbidden', message: 'You may not record visit content' },
      });
    }
    return visit;
  }

  /**
   * PATCH /visits/{id}/vitals: merges the provided fields over the stored
   * vitals (canonical keys only) while IN_PROGRESS. Audited visit.vitals_updated.
   */
  async updateVitals(visitId: string, dto: VitalsDto, principal: StaffPrincipal): Promise<VisitDetailDto> {
    const visit = await this.authorizeMutation(visitId, principal);
    const provided = Object.fromEntries(
      Object.entries(dto).filter(([, v]) => v !== undefined)
    ) as Vitals;
    if (Object.keys(provided).length === 0) {
      throw new BadRequestException({
        error: { code: 'vitals_empty', message: 'Provide at least one vitals field' },
      });
    }
    const merged: Record<string, number> = {
      ...(mapVitals(visit.vitals) ?? {}),
      ...provided,
    };
    await this.prisma.visit.update({ where: { id: visitId }, data: { vitals: merged } });
    await this.audit.append({
      action: 'visit.vitals_updated',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      after: merged,
    });
    return this.detail(visitId);
  }

  /**
   * POST /visits/{id}/notes: type `note` only while IN_PROGRESS (the
   * `correction` path arrives in Task 4 as its own endpoint). Audited
   * visit.note_added with the note content in `after` (never logged).
   */
  async addNote(visitId: string, dto: AddNoteDto, principal: StaffPrincipal): Promise<ClinicalNoteDto> {
    const visit = await this.authorizeMutation(visitId, principal);
    if (dto.type !== 'note') {
      throw new BadRequestException({
        error: { code: 'correction_not_supported', message: 'Correction notes are not available on this endpoint' },
      });
    }
    const note = await this.prisma.clinicalNote.create({
      data: {
        patientId: visit.patientId,
        visitId,
        authorId: principal.userId,
        type: ClinicalNoteType.NOTE,
        body: dto.body,
      },
    });
    await this.audit.append({
      action: 'visit.note_added',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      after: { id: note.id, type: note.type, body: note.body },
    });
    return toClinicalNoteDto(note);
  }

  /**
   * POST /visits/{id}/diagnoses: a new primary demotes the visit's current
   * primary in the same transaction. Audited visit.diagnosis_added.
   */
  async addDiagnosis(
    visitId: string,
    dto: AddDiagnosisDto,
    principal: StaffPrincipal
  ): Promise<DiagnosisDto> {
    const visit = await this.authorizeMutation(visitId, principal);
    const isPrimary = dto.isPrimary === true;
    const created = await this.prisma.$transaction(async (tx) => {
      if (isPrimary) {
        await tx.diagnosis.updateMany({ where: { visitId, isPrimary: true }, data: { isPrimary: false } });
      }
      return tx.diagnosis.create({
        data: { visitId, text: dto.text, icd10Code: dto.icd10Code ?? null, isPrimary },
      });
    });
    await this.audit.append({
      action: 'visit.diagnosis_added',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      after: { id: created.id, text: created.text, icd10Code: created.icd10Code, isPrimary: created.isPrimary },
    });
    return toDiagnosisDto(created);
  }

  /**
   * DELETE /visits/{id}/diagnoses/{did}: real delete, allowed only while the
   * visit is IN_PROGRESS (completed-visit diagnoses are immutable). Audited
   * visit.diagnosis_removed with the removed content in `before`.
   */
  async removeDiagnosis(visitId: string, diagnosisId: string, principal: StaffPrincipal): Promise<void> {
    const visit = await this.authorizeMutation(visitId, principal);
    const diagnosis = await this.prisma.diagnosis.findFirst({ where: { id: diagnosisId, visitId } });
    if (!diagnosis) throw this.notFound('diagnosis_not_found', 'Diagnosis not found');
    await this.prisma.diagnosis.delete({ where: { id: diagnosis.id } });
    await this.audit.append({
      action: 'visit.diagnosis_removed',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      before: { id: diagnosis.id, text: diagnosis.text, icd10Code: diagnosis.icd10Code, isPrimary: diagnosis.isPrimary },
    });
  }

  /**
   * Write guard for the e-prescription (Task 5): same 404 -> 409 -> 403 chain
   * as authorizeMutation, but SUPER_ADMIN is NOT an authoring role — the matrix
   * "Write prescriptions" is DOCTOR-only, so SA/BA/REC all get 403 forbidden
   * (a doctor who doesn't own the visit gets 403 visit_foreign).
   */
  private async authorizePrescriptionWrite(visitId: string, principal: StaffPrincipal) {
    const visit = await this.prisma.visit.findUnique({ where: { id: visitId } });
    if (!visit) throw this.notFound('visit_not_found', 'Visit not found');
    if (visit.status === VisitStatus.COMPLETED) {
      throw new ConflictException({
        error: { code: 'visit_completed', message: 'Visit is completed and locked' },
      });
    }
    if (principal.role !== StaffRole.DOCTOR) {
      throw new ForbiddenException({
        error: { code: 'forbidden', message: 'You may not write prescriptions' },
      });
    }
    const self = await this.prisma.doctor.findUnique({ where: { userId: principal.userId } });
    if (!self || visit.doctorId !== self.id) {
      throw new ForbiddenException({
        error: { code: 'visit_foreign', message: 'You may only write prescriptions for your own visits' },
      });
    }
    return visit;
  }

  /**
   * POST /visits/{id}/prescription (Task 5): DOCTOR (own) only. One
   * prescription per visit — the row is created lazily (doctorId = the visit's
   * Doctor row) and every save REPLACES ALL lines (deleteMany + createMany)
   * in one transaction while the visit is IN_PROGRESS. `notes` is updated only
   * when provided. Audited prescription.saved with the line content in `after`
   * (never logged).
   */
  async savePrescription(
    visitId: string,
    dto: SavePrescriptionDto,
    principal: StaffPrincipal
  ): Promise<PrescriptionDto> {
    const visit = await this.authorizePrescriptionWrite(visitId, principal);
    const saved = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.prescription.findUnique({ where: { visitId } });
      if (existing) {
        await tx.prescriptionLine.deleteMany({ where: { prescriptionId: existing.id } });
      }
      const prescription = existing
        ? await tx.prescription.update({
            where: { id: existing.id },
            data: { notes: dto.notes !== undefined ? dto.notes : undefined },
          })
        : await tx.prescription.create({
            data: { visitId, doctorId: visit.doctorId, notes: dto.notes ?? null },
          });
      await tx.prescriptionLine.createMany({
        data: dto.lines.map((line) => ({
          prescriptionId: prescription.id,
          medication: line.medication,
          dose: line.dose,
          route: line.route,
          frequency: line.frequency,
          duration: line.duration,
          notes: line.notes ?? null,
        })),
      });
      return prescription;
    });
    await this.audit.append({
      action: 'prescription.saved',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      after: {
        prescriptionId: saved.id,
        notes: saved.notes,
        lines: dto.lines.map((line) => ({
          medication: line.medication,
          dose: line.dose,
          route: line.route,
          frequency: line.frequency,
          duration: line.duration,
          notes: line.notes ?? null,
        })),
      },
    });
    return this.prescriptionDto(visitId, saved);
  }

  /**
   * GET /visits/{id}/prescription (Task 5): DOC own visits only (else 404, no
   * existence leak), BA branch-scoped (else 404), SA unrestricted. Read is
   * always allowed — including on COMPLETED visits. Returns null while the
   * visit has no prescription yet (lazy create on first save). Every read is
   * staff access to a patient record: audited prescription.view (AGENTS.md D).
   */
  async getPrescription(visitId: string, principal: StaffPrincipal): Promise<PrescriptionDto | null> {
    const visit = await this.prisma.visit.findUnique({ where: { id: visitId } });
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

    const prescription = await this.prisma.prescription.findUnique({
      where: { visitId },
      include: { lines: { orderBy: { createdAt: 'asc' } } },
    });

    await this.audit.append({
      action: 'prescription.view',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
    });

    if (!prescription) return null;
    return {
      id: prescription.id,
      visitId: prescription.visitId,
      doctorId: prescription.doctorId,
      notes: prescription.notes,
      issuedAt: prescription.issuedAt,
      lines: prescription.lines.map(toRxLineDto),
    };
  }

  private async prescriptionDto(
    visitId: string,
    p: { id: string; doctorId: string; notes: string | null; issuedAt: Date | null }
  ): Promise<PrescriptionDto> {
    const lines = await this.prisma.prescriptionLine.findMany({
      where: { prescriptionId: p.id },
      orderBy: { createdAt: 'asc' },
    });
    return {
      id: p.id,
      visitId,
      doctorId: p.doctorId,
      notes: p.notes,
      issuedAt: p.issuedAt,
      lines: lines.map(toRxLineDto),
    };
  }

  /**
   * Role check shared by complete/correction: SUPER_ADMIN passes; DOCTOR only
   * for their own visits (same Doctor-row resolution as the guard — the
   * principal carries the user id, the visit carries the Doctor row id),
   * else 403 (visit_foreign / forbidden).
   */
  private async assertCanFinalize(principal: StaffPrincipal, visit: { doctorId: string }) {
    if (principal.role === StaffRole.DOCTOR) {
      const self = await this.prisma.doctor.findUnique({ where: { userId: principal.userId } });
      if (!self || visit.doctorId !== self.id) {
        throw new ForbiddenException({
          error: { code: 'visit_foreign', message: 'You may only act on your own visits' },
        });
      }
    } else if (principal.role !== StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException({
        error: { code: 'forbidden', message: 'You may not complete visits or add corrections' },
      });
    }
  }

  /**
   * POST /visits/{id}/complete (Task 4, ADR-0010): DOC (own)/SA. One
   * transaction: visit -> COMPLETED + completedAt; prescription.issuedAt if a
   * prescription row already exists (created lazily by a later task — no row,
   * no write); appointment -> COMPLETED if the visit has an appointmentId.
   * A second complete is 409 visit_completed. Audited visit.completed.
   */
  async complete(visitId: string, principal: StaffPrincipal): Promise<VisitDetailDto> {
    const visit = await this.prisma.visit.findUnique({ where: { id: visitId } });
    if (!visit) throw this.notFound('visit_not_found', 'Visit not found');
    if (visit.status === VisitStatus.COMPLETED) {
      throw new ConflictException({
        error: { code: 'visit_completed', message: 'Visit is already completed and locked' },
      });
    }
    await this.assertCanFinalize(principal, visit);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.visit.update({
        where: { id: visitId },
        data: { status: VisitStatus.COMPLETED, completedAt: now },
      });
      const prescription = await tx.prescription.findUnique({ where: { visitId } });
      if (prescription) {
        await tx.prescription.update({ where: { id: prescription.id }, data: { issuedAt: now } });
      }
      if (visit.appointmentId) {
        await tx.appointment.update({
          where: { id: visit.appointmentId },
          data: { status: AppointmentStatus.COMPLETED },
        });
      }
      // R5: auto-draft the invoice in the same transaction (no-op if the
      // visit already has an invoice — e.g. a manual one was created first).
      await this.billing.createAutoDraftForVisit(tx, visit);
    });
    await this.audit.append({
      action: 'visit.completed',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      after: { status: 'COMPLETED', completedAt: now },
    });
    return this.detail(visitId);
  }

  /**
   * POST /visits/{id}/corrections (Task 4, ADR-0010): DOC (own)/SA, allowed
   * ONLY when the visit is COMPLETED (409 visit_in_progress while open —
   * status is checked BEFORE role, matching the guard's 404 -> 409 -> 403
   * chain). Creates a ClinicalNote of type CORRECTION attributed to the
   * author — the only clinical write allowed after the lock. Audited
   * visit.correction_added with the correction body in `after` only (never
   * logged).
   */
  async addCorrection(
    visitId: string,
    dto: AddCorrectionDto,
    principal: StaffPrincipal
  ): Promise<ClinicalNoteDto> {
    const visit = await this.prisma.visit.findUnique({ where: { id: visitId } });
    if (!visit) throw this.notFound('visit_not_found', 'Visit not found');
    if (visit.status !== VisitStatus.COMPLETED) {
      throw new ConflictException({
        error: { code: 'visit_in_progress', message: 'Corrections are only allowed after the visit is completed' },
      });
    }
    await this.assertCanFinalize(principal, visit);
    const note = await this.prisma.clinicalNote.create({
      data: {
        patientId: visit.patientId,
        visitId,
        authorId: principal.userId,
        type: ClinicalNoteType.CORRECTION,
        body: dto.body,
      },
    });
    await this.audit.append({
      action: 'visit.correction_added',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'visit',
      entityId: visitId,
      branchId: visit.branchId,
      after: { id: note.id, type: note.type, body: note.body },
    });
    return toClinicalNoteDto(note);
  }

  /** Full clinical read of a visit (no access check, no audit). */
  private async detail(visitId: string): Promise<VisitDetailDto> {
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
    return {
      ...toVisitDto(visit),
      patient: visit.patient,
      vitals: mapVitals(visit.vitals),
      diagnoses: visit.diagnoses.map(toDiagnosisDto),
      notes: visit.clinicalNotes.map(toClinicalNoteDto),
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

function toDiagnosisDto(d: { id: string; text: string; icd10Code: string | null; isPrimary: boolean; createdAt: Date }): DiagnosisDto {
  return {
    id: d.id,
    text: d.text,
    icd10Code: d.icd10Code,
    isPrimary: d.isPrimary,
    createdAt: d.createdAt,
  };
}

function toRxLineDto(l: {
  medication: string;
  dose: string;
  route: string;
  frequency: string;
  duration: string;
  notes: string | null;
}): RxLineDto {
  return {
    medication: l.medication,
    dose: l.dose,
    route: l.route,
    frequency: l.frequency,
    duration: l.duration,
    notes: l.notes ?? undefined,
  };
}

function toClinicalNoteDto(n: { id: string; type: ClinicalNoteType; body: string; authorId: string; createdAt: Date }): ClinicalNoteDto {
  return {
    id: n.id,
    type: n.type,
    body: n.body,
    authorId: n.authorId,
    createdAt: n.createdAt,
  };
}

/**
 * visit.vitals JSON -> Vitals. Canonical stored keys only (temperatureC,
 * bpSystolic, bpDiastolic, heartRate, weightKg, heightCm, spo2); writes are
 * range-validated by VitalsDto.
 */
function mapVitals(raw: Prisma.JsonValue | null): Vitals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const num = (x: unknown): number | undefined =>
    typeof x === 'number' && Number.isFinite(x) ? x : undefined;
  return {
    temperatureC: num(v.temperatureC),
    bpSystolic: num(v.bpSystolic),
    bpDiastolic: num(v.bpDiastolic),
    heartRate: num(v.heartRate),
    weightKg: num(v.weightKg),
    heightCm: num(v.heightCm),
    spo2: num(v.spo2),
  };
}
