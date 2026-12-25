import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, StaffRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import {
  CreatePatientDto,
  PatientPortalTimeline,
  PatientPortalVisit,
  TimelineDiagnosisDto,
  TimelineDto,
  TimelineEntry,
  TimelineNoteDto,
  TimelineRxLineDto,
  TimelineVitals,
  UpdatePatientDto,
} from './patients.dto';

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

  /**
   * Patient 360 timeline (Task 9): GET /patients/{id}/timeline.
   * Roles (guard): SA / BA / DOC — REC is 403. Patient-level 404 mirrors
   * GET /patients/{id}: a BA sees the patient only if it is reachable via
   * their branch (creator branch or an appointment there); SA and DOC read
   * ANY patient (cross-branch read per docs/02 notes). Entry filtering:
   * BA is restricted to their visible branches, SA/DOC see all branches.
   * Entries: visit / lab / prescription, sorted by `at` DESC. Every
   * successful staff GET is audited patient.timeline_viewed (ids only —
   * no clinical content in the payload).
   */
  async timeline(principal: StaffPrincipal, id: string, ip?: string): Promise<TimelineDto> {
    const patient = await this.prisma.patient.findUnique({ where: { id } });
    if (!patient) throw this.notFound();

    const unrestricted =
      principal.role === StaffRole.SUPER_ADMIN || principal.role === StaffRole.DOCTOR;
    if (!unrestricted) await this.assertPatientVisible(principal, patient.id);

    const entryScope: { branchId?: { in: string[] } } =
      unrestricted ? {} : { branchId: { in: principal.branchIds } };

    const [visits, labOrders] = await Promise.all([
      this.prisma.visit.findMany({
        where: { patientId: id, ...entryScope },
        include: {
          diagnoses: { orderBy: { createdAt: 'asc' } },
          clinicalNotes: { orderBy: { createdAt: 'asc' } },
          doctor: { include: { user: { select: { fullName: true } } } },
          prescription: {
            include: {
              lines: { orderBy: { createdAt: 'asc' } },
              doctor: { include: { user: { select: { fullName: true } } } },
            },
          },
        },
      }),
      this.prisma.labOrder.findMany({
        where: { visit: { patientId: id }, ...entryScope },
        include: { labTest: true, result: true },
      }),
    ]);

    const entries: TimelineEntry[] = [];
    for (const v of visits) {
      entries.push({
        kind: 'visit',
        at: v.startedAt,
        visitId: v.id,
        branchId: v.branchId,
        doctorName: v.doctor.user.fullName,
        status: v.status,
        vitals: mapTimelineVitals(v.vitals),
        diagnoses: v.diagnoses.map(toTimelineDiagnosis),
        notes: v.clinicalNotes.map(toTimelineNote),
        appointmentId: v.appointmentId,
      });
      if (v.prescription) {
        const p = v.prescription;
        entries.push({
          kind: 'prescription',
          at: p.issuedAt ?? v.startedAt,
          visitId: v.id,
          doctorName: p.doctor.user.fullName,
          lines: p.lines.map(toTimelineRxLine),
          issuedAt: p.issuedAt,
        });
      }
    }
    for (const o of labOrders) {
      entries.push({
        kind: 'lab',
        at: o.createdAt,
        labOrderId: o.id,
        testNameAr: o.labTest.nameAr,
        testNameEn: o.labTest.nameEn,
        status: o.status,
        result: o.result
          ? {
              // fixed 2dp — Decimal.toString() normalizes trailing zeros away ("12.5")
              valueNumeric: o.result.valueNumeric === null ? null : o.result.valueNumeric.toFixed(2),
              valueText: o.result.valueText,
              enteredBy: o.result.enteredBy,
              enteredAt: o.result.enteredAt,
              source: o.result.source,
            }
          : null,
      });
    }
    entries.sort((a, b) => b.at.getTime() - a.at.getTime());

    await this.audit.append({
      action: 'patient.timeline_viewed',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'patient',
      entityId: id,
      branchId: principal.branchIds[0] ?? null,
      ip,
      // ids only — clinical content (diagnoses, notes, values) never goes in the audit row
      after: { entryIds: entries.map((e) => (e.kind === 'lab' ? e.labOrderId : e.visitId)) },
    });

    return {
      patient: {
        id: patient.id,
        fullNameAr: patient.fullNameAr,
        fullNameEn: patient.fullNameEn,
        mobile: patient.mobile,
        dob: patient.dob,
        gender: patient.gender,
        bloodType: patient.bloodType,
        allergies: patient.allergies,
        active: patient.active,
      },
      entries,
    };
  }

  /**
   * Patient portal timeline (Phase 3, Task 11): GET /me/timeline. The
   * caller's own visits (resolved via patient.userId — a portal user without
   * a patient row simply sees an empty timeline), newest first, cap 50.
   * Own-data read: no audit row.
   */
  async patientTimeline(patientUserId: string): Promise<PatientPortalTimeline> {
    const visits = await this.prisma.visit.findMany({
      where: { patient: { userId: patientUserId } },
      include: {
        diagnoses: { orderBy: { createdAt: 'asc' } },
        prescription: { include: { lines: { orderBy: { createdAt: 'asc' } } } },
        labOrders: { include: { labTest: { select: { nameAr: true, unit: true } }, result: true } },
      },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });
    return { visits: visits.map(toPatientPortalVisit) };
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

// ---------- timeline mappers (mirror the visits/labs DTO mappers, inlined —
// no cross-module wiring for a single consumer) ----------

function toTimelineDiagnosis(d: { id: string; text: string; icd10Code: string | null; isPrimary: boolean; createdAt: Date }): TimelineDiagnosisDto {
  return { id: d.id, text: d.text, icd10Code: d.icd10Code, isPrimary: d.isPrimary, createdAt: d.createdAt };
}

function toTimelineNote(n: { id: string; type: string; body: string; authorId: string; createdAt: Date }): TimelineNoteDto {
  return { id: n.id, type: n.type, body: n.body, authorId: n.authorId, createdAt: n.createdAt };
}

function toTimelineRxLine(l: {
  medication: string;
  dose: string;
  route: string;
  frequency: string;
  duration: string;
  notes: string | null;
}): TimelineRxLineDto {
  return { medication: l.medication, dose: l.dose, route: l.route, frequency: l.frequency, duration: l.duration, notes: l.notes ?? null };
}

/** Task-11 portal visit row: patient-facing fields only, ordered children. */
function toPatientPortalVisit(v: {
  id: string;
  startedAt: Date;
  completedAt: Date | null;
  status: string;
  diagnoses: { text: string; icd10Code: string | null; isPrimary: boolean }[];
  prescription: {
    notes: string | null;
    lines: {
      medication: string;
      dose: string;
      route: string;
      frequency: string;
      duration: string;
      notes: string | null;
    }[];
  } | null;
  labOrders: {
    labTest: { nameAr: string; unit: string | null };
    result: {
      valueNumeric: Prisma.Decimal | null;
      valueText: string | null;
      enteredAt: Date;
      source: string;
    } | null;
  }[];
}): PatientPortalVisit {
  return {
    visitId: v.id,
    startedAt: v.startedAt,
    completedAt: v.completedAt,
    status: v.status,
    diagnoses: v.diagnoses.map((d) => ({ text: d.text, icd10Code: d.icd10Code, isPrimary: d.isPrimary })),
    prescription: v.prescription
      ? {
          notes: v.prescription.notes,
          lines: v.prescription.lines.map((l) => ({
            medication: l.medication,
            dose: l.dose,
            route: l.route,
            frequency: l.frequency,
            duration: l.duration,
            notes: l.notes ?? null,
          })),
        }
      : null,
    labResults: v.labOrders.flatMap((o) =>
      o.result === null
        ? []
        : [
            {
              nameAr: o.labTest.nameAr,
              unit: o.labTest.unit,
              // Task-11 rule: the numeric value wins; the text column is the fallback.
              valueText:
                o.result.valueNumeric !== null ? o.result.valueNumeric.toString() : (o.result.valueText ?? ''),
              enteredAt: o.result.enteredAt,
              source: o.result.source,
            },
          ],
    ),
  };
}

/** visit.vitals JSON -> TimelineVitals (canonical stored keys only). */
function mapTimelineVitals(raw: Prisma.JsonValue | null): TimelineVitals | null {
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
