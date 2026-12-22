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

/**
 * Phase 2 clinical schema guarantees (docs/05-data-model.md §Clinical):
 * - visit↔appointment is at most one visit per appointment (unique appointmentId)
 * - one prescription per visit; one result per lab order
 * - every table carries a creation timestamp; only visit and lab_test (mutable
 *   administrative-ish clinical tables) carry updatedAt (ADR-0010: clinical children
 *   are append-only in practice)
 */
describe('Phase 2 schema: clinical tables', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  it('the 8 clinical tables exist', async () => {
    const tables = [
      'visit',
      'diagnosis',
      'clinical_note',
      'lab_test',
      'lab_order',
      'lab_result',
      'prescription',
      'prescription_line',
    ];
    for (const table of tables) {
      const rows = await prisma.$queryRaw<{ table_name: string }[]>`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ${table}
      `;
      expect(rows, `table ${table}`).toHaveLength(1);
    }
  });

  it('visit.appointmentId is unique (one visit per appointment)', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>
    `SELECT indexname FROM pg_indexes
     WHERE tablename = 'visit' AND indexname LIKE 'visit_appointmentId%'
       AND indexdef LIKE '%UNIQUE%'
    `;
    expect(rows).toHaveLength(1);
  });

  it('prescription.visitId is unique (one prescription per visit)', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>
    `SELECT indexname FROM pg_indexes
     WHERE tablename = 'prescription' AND indexname LIKE 'prescription_visitId%'
       AND indexdef LIKE '%UNIQUE%'
    `;
    expect(rows).toHaveLength(1);
  });

  it('lab_result.labOrderId is unique (one result per order)', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>
    `SELECT indexname FROM pg_indexes
     WHERE tablename = 'lab_result' AND indexname LIKE 'lab_result_labOrderId%'
       AND indexdef LIKE '%UNIQUE%'
    `;
    expect(rows).toHaveLength(1);
  });

  it('every clinical table has a created_at-style timestamp; updatedAt only on visit and lab_test', async () => {
    const column = async (table: string, column_name: string) =>
      await prisma.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}
          AND column_name = ${column_name}
      `;

    // created_at-style (camelCase per repo convention — see Phase 1 test ruling).
    const withCreatedAt = [
      'visit',
      'diagnosis',
      'clinical_note',
      'lab_test',
      'lab_order',
      'prescription',
      'prescription_line',
    ];
    for (const t of withCreatedAt) {
      expect(await column(t, 'createdAt'), `${t}.createdAt`).toHaveLength(1);
    }
    // lab_result's design timestamp is entered_at.
    expect(await column('lab_result', 'enteredAt'), 'lab_result.enteredAt').toHaveLength(1);

    // updatedAt only on visit and lab_test.
    for (const t of ['visit', 'lab_test']) {
      expect(await column(t, 'updatedAt'), `${t}.updatedAt`).toHaveLength(1);
    }
    for (const t of [
      'diagnosis',
      'clinical_note',
      'lab_order',
      'lab_result',
      'prescription',
      'prescription_line',
    ]) {
      expect(await column(t, 'updatedAt'), `${t} should have no updatedAt`).toHaveLength(0);
    }
  });
});
