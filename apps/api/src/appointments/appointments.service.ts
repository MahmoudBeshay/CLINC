import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppointmentSource, AppointmentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { SlotsService } from '../slots/slots.service';
import { cairoDate } from '../slots/cairo-tz';
import { NotificationService } from '../notifications/notification.service';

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
