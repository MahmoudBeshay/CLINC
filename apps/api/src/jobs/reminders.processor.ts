import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';

/**
 * Reminder processor (docs/01-prd.md F10): notifies the patient 24h before the
 * appointment — only if it is still SCHEDULED (a cancel in the meantime is a
 * no-op; the job is normally dropped on cancel).
 */
@Injectable()
export class RemindersProcessor {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: NotificationService,
  ) {}

  async run(payload: { appointmentId: string }): Promise<void> {
    const appt = await this.prisma.appointment.findUnique({
      where: { id: payload.appointmentId },
      include: { patient: { select: { userId: true } } },
    });
    if (!appt || appt.status !== 'SCHEDULED' || !appt.patient.userId) return;
    await this.notifier.notify(appt.patient.userId, 'appointment_reminder', {
      appointmentId: appt.id,
      slotStart: appt.slotStart.toISOString(),
    });
  }
}
