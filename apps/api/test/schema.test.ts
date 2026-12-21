import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { createTestApp } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { Prisma } from '@prisma/client';

/**
 * Phase 1 schema guarantees (docs/05-data-model.md):
 * - the atomic slot claim lives in a UNIQUE PARTIAL index on
 *   appointment(doctor_id, slot_start) WHERE status IN ('SCHEDULED','CHECKED_IN')
 * - patients are global identities (user.is_patient_account)
 */
describe('Phase 1 schema: slot-claim partial index + patient identity', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  it('partial index appointment_slot_claim exists on (doctor_id, slot_start)', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'appointment' AND indexname = 'appointment_slot_claim'
    `;
    expect(rows).toHaveLength(1);
  });

  it('user.isPatientAccount column exists (global patient identity)', async () => {
    // Ruling: Phase 0 convention is camelCase columns + snake_case tables (@@map);
    // docs/05 prose says snake_case — code convention wins, doc updated in Task 12.
    const rows = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'user' AND column_name = 'isPatientAccount'
    `;
    expect(rows).toHaveLength(1);
  });

  it('enforces no double-book: second SCHEDULED row for same doctor+slot is rejected', async () => {
    await prisma.branch.create({ data: { id: 'sch-branch', name: 'Sch Branch' } });
    await prisma.user.create({ data: { id: 'sch-doctor-user', fullName: 'Doc', phone: '+201300000001' } });
    await prisma.doctor.create({ data: { id: 'sch-doctor', userId: 'sch-doctor-user', slotMinutes: 15 } });
    await prisma.user.create({
      data: { id: 'sch-patient-user', fullName: 'Pat', phone: '+201300000002', isPatientAccount: true },
    });
    await prisma.patient.create({
      data: { id: 'sch-patient', userId: 'sch-patient-user', fullNameAr: 'م', mobile: '+201300000002' },
    });

    const slotStart = new Date('2026-12-28T09:00:00.000Z');
    const make = () =>
      prisma.appointment.create({
        data: {
          branchId: 'sch-branch',
          patientId: 'sch-patient',
          doctorId: 'sch-doctor',
          slotStart,
          slotMinutes: 15,
          status: 'SCHEDULED',
          source: 'RECEPTION',
        },
      });

    await make();
    await expect(make()).rejects.toThrow(Prisma.PrismaClientKnownRequestError);
  });

  it('partial index is partial: CANCELLED appointments do not block the slot', async () => {
    const slotStart = new Date('2026-12-28T10:00:00.000Z');
    const base = {
      branchId: 'sch-branch',
      patientId: 'sch-patient',
      doctorId: 'sch-doctor',
      slotStart,
      slotMinutes: 15,
      source: 'RECEPTION' as const,
    };
    await prisma.appointment.create({ data: { ...base, status: 'CANCELLED', cancelBy: 'sch-doctor-user' } });
    // A scheduled appointment on the same slot must now be allowed (cancels free the slot).
    const appt = await prisma.appointment.create({ data: { ...base, status: 'SCHEDULED' } });
    expect(appt.status).toBe('SCHEDULED');
  });
});
