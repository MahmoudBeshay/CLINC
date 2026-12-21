import { Injectable, NotFoundException } from '@nestjs/common';
import { Appointment } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Patient self-scope (AGENTS §D): the single choke point that keeps a patient
 * token from reaching anyone but its own records. 404 (never 403) so foreign
 * ids leak no existence.
 */
@Injectable()
export class PatientSelfScope {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns the appointment if it belongs to the caller, else 404. */
  async assertOwnAppointment(patientUserId: string, appointmentId: string): Promise<Appointment> {
    const appt = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      select: { id: true, patientId: true },
    });
    if (!appt) throw this.notFound();
    const patient = await this.prisma.patient.findUnique({
      where: { id: appt.patientId },
      select: { userId: true },
    });
    if (patient?.userId !== patientUserId) throw this.notFound();
    return this.prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } });
  }

  private notFound() {
    return new NotFoundException({ error: { code: 'patient_not_found', message: 'Not found' } });
  }
}
