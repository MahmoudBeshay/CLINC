import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppointmentSource, AppointmentStatus, Prisma, VisitStatus } from '@prisma/client';import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { SlotsService } from '../slots/slots.service';
import { cairoDate, toCairoDayKey } from '../slots/cairo-tz';
import { NotificationService } from '../notifications/notification.service';
import { PatientSelfScope } from '../patients/patient-self-scope';

export interface BookAppointmentInput {
  doctorUserId: string;
  branchId: string;
  slotStart: string; // ISO
  source?: string; // staff only: 'reception' | 'walk_in'
  patientId?: string; // staff only: required
}

type Principal = StaffPrincipal | { type: 'patient'; userId: string };

/**
 * Booking (docs/01-prd.md F3, AC3): the concurrency guarantee is the DB's
 * unique partial index — the insert either wins or throws P2002 -> 409
 * slot_taken. No application-level lock.
 */
@Injectable()
export class AppointmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slots: SlotsService,
    private readonly scope: BranchScopeService,
    private readonly audit: AuditService,
    private readonly notifier: NotificationService,
    private readonly selfScope: PatientSelfScope,
  ) {}

  async book(principal: Principal, dto: BookAppointmentInput) {
    const now = new Date();
    const isStaff = 'role' in (principal as object);

    const doctor = await this.prisma.doctor.findUnique({ where: { userId: dto.doctorUserId } });
    if (!doctor) throw this.notFound('doctor_not_found', 'Doctor not found');

    const slotStart = new Date(dto.slotStart);
    if (Number.isNaN(slotStart.getTime())) throw this.badSlot();
    if (slotStart.getTime() <= now.getTime()) throw this.badSlot();
    if (!this.slots.isWithinWindow(cairoDateFromInstant(slotStart), now)) {
      throw new UnprocessableEntityException({
        error: { code: 'date_out_of_window', message: 'Date is outside the 30-day booking window' },
      });
    }
    let patient;
    let source: AppointmentSource;
    if (isStaff) {
      const staff = principal as StaffPrincipal;
      if (!dto.patientId) {
        throw new BadRequestException({
          error: { code: 'patient_required', message: 'patientId is required for staff bookings' },
        });
      }
      const visible = this.scope.visibleBranchIds(staff);
      if (visible !== 'all' && !visible.includes(dto.branchId)) {
        throw this.notFound('not_found', 'Not in your branch');
      }
      patient = await this.prisma.patient.findUnique({ where: { id: dto.patientId } });
      if (!patient) throw this.notFound('patient_not_found', 'Patient not found');
      source = dto.source === 'walk_in' ? AppointmentSource.WALK_IN : AppointmentSource.RECEPTION;
    } else {
      const scheduled = await this.prisma.doctorSchedule.findFirst({
        where: { doctorId: doctor.id, branchId: dto.branchId },
        select: { id: true },
      });
      if (!scheduled) throw this.notFound('not_found', 'Doctor not scheduled on this branch');
      patient = await this.prisma.patient.findUnique({ where: { userId: principal.userId } });
      if (!patient) throw this.notFound('patient_not_found', 'No patient record for this account');
      source = AppointmentSource.PATIENT;
    }

    let appt;
    try {
      appt = await this.prisma.appointment.create({
        data: {
          branchId: dto.branchId,
          patientId: patient.id,
          doctorId: doctor.id,
          slotStart,
          slotMinutes: doctor.slotMinutes,
          status: AppointmentStatus.SCHEDULED,
          source,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException({
          error: { code: 'slot_taken', message: 'That slot was just taken. Pick another.' },
        });
      }
      throw e;
    }

    // Best-effort confirmation (F10): in-app + SMS. Skipped when the patient
    // has no portal identity yet (no user to notify).
    if (patient.userId) {
      await this.notifier.notify(patient.userId, 'booking_confirm', {
        appointmentId: appt.id,
        slotStart: appt.slotStart.toISOString(),
      });
      // 24h reminder (F10): enqueued now, claimed by the job runner when due.
      await this.prisma.job.create({
        data: {
          type: 'appointment_reminder',
          payload: { appointmentId: appt.id },
          runAfter: new Date(appt.slotStart.getTime() - 24 * 3600_000),
        },
      });
    }

    if (isStaff) {
      const staff = principal as StaffPrincipal;
      await this.audit.append({
        action: 'appointment_created',
        actorId: staff.userId,
        actorRole: staff.role,
        entityType: 'appointment',
        entityId: appt.id,
        branchId: dto.branchId,
        after: { patientId: patient.id, slotStart: appt.slotStart.toISOString(), source },
      });
    }
    return appt;
  }

  // ---------- state machine (Task 8) ----------

  async changeStatus(
    principal: Principal,
    id: string,
    body: { status: string; cancelReason?: string },
  ) {
    const isStaff = 'role' in (principal as object);
    const now = new Date();

    let appt;
    if (isStaff) {
      const staff = principal as StaffPrincipal;
      if (!['RECEPTIONIST', 'BRANCH_ADMIN', 'SUPER_ADMIN'].includes(staff.role)) {
        throw new ForbiddenException({ error: { code: 'forbidden', message: 'Not allowed' } });
      }
      appt = await this.prisma.appointment.findUnique({ where: { id } });
      if (!appt) throw this.notFound('patient_not_found', 'Not found');
      const visible = this.scope.visibleBranchIds(staff);
      if (visible !== 'all' && !visible.includes(appt.branchId)) {
        throw this.notFound('patient_not_found', 'Not found');
      }
    } else {
      appt = await this.selfScope.assertOwnAppointment(principal.userId, id);
    }

    const to = body.status as AppointmentStatus;
    if (!(to in APPOINTMENT_STATUS_SET)) {
      throw this.invalidTransition();
    }

    if (appt.status === AppointmentStatus.SCHEDULED && to === AppointmentStatus.CANCELLED) {
      if (!isStaff && !this.slots.isCancellableByPatient(appt.slotStart, now)) {
        throw new UnprocessableEntityException({
          error: {
            code: 'cancellation_too_late',
            message: 'Self-cancellation is possible up to 24h before. Call the front desk.',
          },
        });
      }
    } else if (!isAllowedTransition(appt.status, to, isStaff)) {
      if (appt.status === AppointmentStatus.CHECKED_IN && to === AppointmentStatus.COMPLETED) {
        throw new UnprocessableEntityException({
          error: { code: 'completed_in_phase2', message: 'Completion is handled by the clinical flow.' },
        });
      }
      throw this.invalidTransition();
    }

    // Phase 2 (Task 2): check-in opens the visit in the same transaction.
    // The unique visit.appointment_id index is the double-check-in guarantee:
    // a racing second check-in fails visit.create with P2002 -> 409 below.
    let updated;
    let visitId: string | null = null;
    try {
      ({ updated, visitId } = await this.prisma.$transaction(async (tx) => {
        const upd = await tx.appointment.update({
          where: { id },
          data: {
            status: to,
            cancelReason: to === AppointmentStatus.CANCELLED ? body.cancelReason ?? null : undefined,
            cancelBy: to === AppointmentStatus.CANCELLED ? principal.userId : undefined,
          },
        });
        let vid: string | null = null;
        if (to === AppointmentStatus.CHECKED_IN) {
          const visit = await tx.visit.create({
            data: {
              appointmentId: upd.id,
              branchId: upd.branchId,
              patientId: upd.patientId,
              doctorId: upd.doctorId,
              status: VisitStatus.IN_PROGRESS,
              startedAt: now,
            },
          });
          vid = visit.id;
        }
        return { updated: upd, visitId: vid };
      }));
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException({
          error: { code: 'visit_already_exists', message: 'A visit for this appointment already exists' },
        });
      }
      throw e;
    }

    if (to === AppointmentStatus.CANCELLED) {
      // A cancelled appointment must not be reminded: drop the queued job.
      await this.prisma.job.deleteMany({
        where: {
          type: 'appointment_reminder',
          status: 'QUEUED',
          payload: { path: ['appointmentId'], equals: updated.id },
        },
      });
    }

    if (updated.patientId) {
      const patient = await this.prisma.patient.findUnique({
        where: { id: updated.patientId },
        select: { userId: true },
      });
      if (patient?.userId) {
        const type = to === AppointmentStatus.CANCELLED ? 'appointment_cancelled' : to === AppointmentStatus.CHECKED_IN ? 'checked_in' : null;
        if (type) {
          await this.notifier.notify(patient.userId, type, {
            appointmentId: updated.id,
            slotStart: updated.slotStart.toISOString(),
          });
        }
      }
    }

    await this.audit.append({
      action: 'appointment_status',
      actorId: principal.userId,
      actorRole: isStaff ? (principal as StaffPrincipal).role : 'patient',
      entityType: 'appointment',
      entityId: updated.id,
      branchId: updated.branchId,
      before: { status: appt.status },
      after: { status: to },
    });
    // Task 12: the check-in response carries the new visit id so the dashboard
    // can link the row to /staff/visits/{visitId} without an extra fetch.
    return visitId ? { ...updated, visitId } : updated;
  }

  // ---------- lists (Task 9) ----------

  async listStaff(
    principal: StaffPrincipal,
    opts: { date?: string; branch?: string; status?: string; page?: number; perPage?: number },
  ) {
    const where: Prisma.AppointmentWhereInput = {};
    const visible = this.scope.visibleBranchIds(principal);
    if (visible !== 'all') where.branchId = { in: visible };
    if (opts.branch) {
      this.scope.assertCanAccessBranch(principal, opts.branch);
      where.branchId = opts.branch;
    }
    if (opts.status && !(opts.status in APPOINTMENT_STATUS_SET)) {
      throw new BadRequestException({ error: { code: 'bad_status', message: 'Unknown status filter' } });
    }
    if (opts.status) where.status = opts.status as AppointmentStatus;
    if (opts.date) where.slotStart = this.dayRange(opts.date);

    const page = Math.max(1, opts.page ?? 1);
    const perPage = Math.min(100, Math.max(1, opts.perPage ?? 20));
    const [data, total] = await Promise.all([
      this.prisma.appointment.findMany({
        where,
        orderBy: opts.date ? { slotStart: 'asc' } : { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.appointment.count({ where }),
    ]);
    return { data, meta: { page, total } };
  }

  async todayStaff(principal: StaffPrincipal) {
    const where: Prisma.AppointmentWhereInput = {};
    const visible = this.scope.visibleBranchIds(principal);
    if (visible !== 'all') where.branchId = { in: visible };
    where.slotStart = this.dayRange(toCairoDayKey(new Date()));
    const data = await this.prisma.appointment.findMany({
      where,
      orderBy: { slotStart: 'asc' },
      include: {
        patient: { select: { fullNameAr: true, mobile: true } },
        // Task 12 dashboard: doctor name column + DOC self-filter (userId);
        // linked visit id powers the Open-visit link for checked-in rows.
        doctor: { select: { userId: true, user: { select: { fullName: true } } } },
        visit: { select: { id: true } },
      },
    });
    return { data };
  }

  async patientList(patientUserId: string, from?: string, to?: string) {
    const patient = await this.prisma.patient.findUnique({ where: { userId: patientUserId } });
    if (!patient) return { data: [] };
    const where: Prisma.AppointmentWhereInput = { patientId: patient.id };
    const range: { gte?: Date; lt?: Date } = {};
    if (from) range.gte = this.dayRange(from).gte;
    if (to) range.lt = this.dayRange(to).lt;
    where.slotStart = range;
    const data = await this.prisma.appointment.findMany({
      where,
      orderBy: { slotStart: 'asc' },
      include: { doctor: { include: { user: { select: { fullName: true } } } } },
    });
    return { data };
  }

  private dayRange(dateStr: string): { gte: Date; lt: Date } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      throw new BadRequestException({ error: { code: 'bad_date', message: 'date must be YYYY-MM-DD' } });
    }
    const [y, m, d] = dateStr.split('-').map(Number);
    const gte = cairoDate(y, m, d);
    return { gte, lt: new Date(gte.getTime() + 86_400_000) };
  }

  private invalidTransition() {
    return new UnprocessableEntityException({
      error: { code: 'invalid_transition', message: 'Not a valid status change' },
    });
  }

  private badSlot() {
    return new UnprocessableEntityException({
      error: { code: 'slot_not_available', message: 'Slot is not bookable' },
    });
  }

  private notFound(code: string, message: string) {
    return new NotFoundException({ error: { code, message } });
  }
}

function cairoDateFromInstant(instant: Date): Date {
  const shifted = new Date(instant.getTime() + 3 * 3600 * 1000);
  return cairoDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

const APPOINTMENT_STATUS_SET: Record<string, true> = {
  SCHEDULED: true,
  CHECKED_IN: true,
  COMPLETED: true,
  CANCELLED: true,
  NO_SHOW: true,
};

function isAllowedTransition(from: AppointmentStatus, to: AppointmentStatus, isStaff: boolean): boolean {
  if (from !== AppointmentStatus.SCHEDULED) return false; // CHECKED_IN→* is Phase 2 (completed) or invalid
  if (to === AppointmentStatus.CANCELLED) return true; // staff always; patient gated by the 24h rule
  if (to === AppointmentStatus.CHECKED_IN || to === AppointmentStatus.NO_SHOW) return isStaff;
  return false;
}
