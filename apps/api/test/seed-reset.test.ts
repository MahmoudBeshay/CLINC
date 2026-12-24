/**
 * Deterministic DB reset (Phase 2.5, Task 3).
 *
 * Runs `resetDatabase()` twice against cms_test and pins the exact row counts
 * the idempotent seed (prisma/seed.ts) produces, so E2E (Tasks 5/6) and the CI
 * verify job (Task 9) get a known deterministic state. Also proves a row
 * inserted between resets is wiped by the second one.
 */
import { afterAll, it, expect } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { resetDatabase } from '../prisma/reset';

const prisma = new PrismaClient();

async function counts() {
  const [
    branch,
    user,
    staffAssignment,
    doctor,
    doctorBranch,
    doctorSchedule,
    patient,
    labTest,
    appointment,
    visit,
    auditLog,
    job,
    notification,
    refreshToken,
    otpCode,
  ] = await Promise.all([
    prisma.branch.count(),
    prisma.user.count(),
    prisma.staffAssignment.count(),
    prisma.doctor.count(),
    prisma.doctorBranch.count(),
    prisma.doctorSchedule.count(),
    prisma.patient.count(),
    prisma.labTest.count(),
    prisma.appointment.count(),
    prisma.visit.count(),
    prisma.auditLog.count(),
    prisma.job.count(),
    prisma.notification.count(),
    prisma.refreshToken.count(),
    prisma.otpCode.count(),
  ]);
  return {
    branch,
    user,
    staffAssignment,
    doctor,
    doctorBranch,
    doctorSchedule,
    patient,
    labTest,
    appointment,
    visit,
    auditLog,
    job,
    notification,
    refreshToken,
    otpCode,
  };
}

// Pinned from prisma/seed.ts (2026-12-23):
// branch: 2 (branch-a, branch-b)
// user: 7 (6 staff + 1 dev patient account)
// staffAssignment: 5 (super admin has none; 5 of 6 staff have one branch)
// doctor: 2, doctorBranch: 2, doctorSchedule: 4 (2 doctors x Mon/Wed)
// patient: 1, labTest: 4
const SEEDED_COUNTS = {
  branch: 2,
  user: 7,
  staffAssignment: 5,
  doctor: 2,
  doctorBranch: 2,
  doctorSchedule: 4,
  patient: 1,
  labTest: 4,
  appointment: 0,
  visit: 0,
  auditLog: 0,
  job: 0,
  notification: 0,
  refreshToken: 0,
  otpCode: 0,
} as const;

// 2x (truncate + spawned tsx seed with argon2) — allow well beyond the 30s default.
it(
  'resetDatabase() is deterministic and wipes rows inserted between resets',
  { timeout: 180_000 },
  async () => {
    await resetDatabase();
    expect(await counts()).toEqual(SEEDED_COUNTS);

    // Scratch row: appointment on the seeded doctor/branch/patient.
    const patient = await prisma.patient.findUnique({ where: { mobile: '+201002000001' } });
    expect(patient).not.toBeNull();
    const scratch = await prisma.appointment.create({
      data: {
        branchId: 'branch-a',
        patientId: patient!.id,
        doctorId: 'doctor-a',
        slotStart: new Date('2027-01-04T09:00:00Z'),
        slotMinutes: 15,
        source: 'RECEPTION',
      },
    });
    expect(await prisma.appointment.count()).toBe(1);

    await resetDatabase();
    expect(await counts()).toEqual(SEEDED_COUNTS);
    expect(await prisma.appointment.findUnique({ where: { id: scratch.id } })).toBeNull();
  }
);

afterAll(async () => {
  await prisma.$disconnect();
});
