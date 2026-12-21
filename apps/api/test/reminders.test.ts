import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';
import { JobsService } from '../src/jobs/jobs.service';

/**
 * Reminder job (ADR-0006, docs/01-prd.md F10, roadmap gate "24h SMS reminder"):
 * booking enqueues a job at slotStart-24h; the claim loop notifies; cancel
 * drops the queued job; failures retry best-effort (max 3 -> FAILED).
 */
const PASSWORD = 'Job-Test-Pass-1!';
const REMINDER_SLOT = new Date('2026-12-28T06:00:00.000Z'); // Mon 09:00 Cairo

describe('job runner + 24h reminder', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const doctorId = 'job-doc';

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'job-a', name: 'A' } });
    await prisma.user.create({
      data: {
        id: 'job-rec',
        fullName: 'JobRec',
        phone: '+202000000001',
        passwordHash: await argon2.hash(PASSWORD),
        role: StaffRole.RECEPTIONIST,
      },
    });
    await prisma.staffAssignment.create({ data: { userId: 'job-rec', branchId: 'job-a' } });
    await prisma.user.create({ data: { id: 'job-doc-user', fullName: 'Dr J', phone: '+202000000099' } });
    await prisma.doctor.create({ data: { id: doctorId, userId: 'job-doc-user', slotMinutes: 15 } });
    await prisma.doctorBranch.create({ data: { doctorId, branchId: 'job-a', consultationFee: 200 } });
    await prisma.doctorSchedule.create({
      data: { doctorId, branchId: 'job-a', weekday: 1, start: '09:00', end: '10:00', breaks: '[]' },
    });
    await prisma.user.create({
      data: { id: 'job-pu', fullName: 'Job Pat', phone: '+202000000098', isPatientAccount: true },
    });
    await prisma.patient.create({
      data: { id: 'job-pat', userId: 'job-pu', fullNameAr: 'تذكير', mobile: '+202000000098' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const bookSlot = async (slotStart: Date) => {
    const login = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: '+202000000001', password: PASSWORD });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({
        doctorUserId: 'job-doc-user',
        branchId: 'job-a',
        patientId: 'job-pat',
        slotStart: slotStart.toISOString(),
      });
    expect(res.status).toBe(201);
    return res.body.data;
  };

  it('booking enqueues an appointment_reminder job at slotStart - 24h (QUEUED)', async () => {
    const appt = await bookSlot(REMINDER_SLOT);
    const job = await prisma.job.findFirst({
      where: { type: 'appointment_reminder', payload: { path: ['appointmentId'], equals: appt.id } },
    });
    expect(job).toBeTruthy();
    expect(job!.status).toBe('QUEUED');
    const expected = new Date(REMINDER_SLOT.getTime() - 24 * 3600_000);
    expect(job!.runAfter.getTime()).toBeCloseTo(expected.getTime(), -3); // ~1s tolerance
  });

  it('claimAndRun notifies when the run time has passed and the appointment is still SCHEDULED', async () => {
    const appt = await bookSlot(new Date('2026-12-28T06:15:00.000Z'));
    // Force the job's run time into the past (the real one is 24h before the slot).
    await prisma.job.updateMany({
      where: { type: 'appointment_reminder', payload: { path: ['appointmentId'], equals: appt.id } },
      data: { runAfter: new Date(Date.now() - 1000) },
    });

    const jobs = app.get(JobsService);
    const claimed = await jobs.claimAndRun();
    expect(claimed).toBeGreaterThanOrEqual(1);

    const rows = await prisma.notification.findMany({
      where: {
        userId: 'job-pu',
        type: 'appointment_reminder',
        payload: { path: ['appointmentId'], equals: appt.id },
      },
    });
    expect(rows.map((r) => r.channel).sort()).toEqual(['in_app', 'sms']);
    const job = await prisma.job.findFirst({
      where: { type: 'appointment_reminder', payload: { path: ['appointmentId'], equals: appt.id } },
    });
    expect(job!.status).toBe('DONE');
  });

  it('cancelling an appointment drops its queued reminder job', async () => {
    const appt = await bookSlot(new Date('2026-12-28T06:30:00.000Z'));
    expect(
      await prisma.job.count({
        where: { type: 'appointment_reminder', payload: { path: ['appointmentId'], equals: appt.id } },
      })
    ).toBe(1);

    const login = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: '+202000000001', password: PASSWORD });
    const cancel = await Request(app.getHttpServer())
      .patch(`/api/v1/appointments/${appt.id}/status`)
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({ status: 'CANCELLED' });
    expect(cancel.status).toBe(200);

    expect(
      await prisma.job.count({
        where: { type: 'appointment_reminder', payload: { path: ['appointmentId'], equals: appt.id } },
      })
    ).toBe(0);
  });

  it('a cancelled appointment is not reminded even if its job survived', async () => {
    const appt = await bookSlot(new Date('2026-12-28T06:45:00.000Z'));
    await prisma.appointment.update({ where: { id: appt.id }, data: { status: 'CANCELLED' } });
    await prisma.job.updateMany({
      where: { type: 'appointment_reminder', payload: { path: ['appointmentId'], equals: appt.id } },
      data: { runAfter: new Date(Date.now() - 1000) },
    });
    const before = await prisma.notification.count({ where: { userId: 'job-pu', type: 'appointment_reminder' } });
    await app.get(JobsService).claimAndRun();
    const after = await prisma.notification.count({ where: { userId: 'job-pu', type: 'appointment_reminder' } });
    expect(after).toBe(before); // no reminder for a cancelled appointment
  });

  it('processor failures retry best-effort: requeue with attempts, FAILED at 3', async () => {
    const failingProcessor = { run: async () => { throw new Error('gateway down'); } } as never;
    const runner = new JobsService(prisma, failingProcessor, { get: () => 'test' } as never);

    const job = await prisma.job.create({
      data: {
        type: 'appointment_reminder',
        payload: { appointmentId: 'no-such-appt' },
        runAfter: new Date(Date.now() - 1000),
      },
    });

    await runner.claimAndRun();
    let row = await prisma.job.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe('QUEUED');
    expect(row!.attempts).toBe(1);
    expect(row!.lastError).toContain('gateway down');
    expect(row!.runAfter.getTime()).toBeGreaterThan(Date.now()); // 5-min backoff

    // Simulate the backoff elapsing, then claim again.
    await prisma.job.update({ where: { id: job.id }, data: { runAfter: new Date(Date.now() - 1000) } });
    await runner.claimAndRun();
    row = await prisma.job.findUnique({ where: { id: job.id } });
    expect(row!.attempts).toBe(2);

    await prisma.job.update({ where: { id: job.id }, data: { runAfter: new Date(Date.now() - 1000) } });
    await runner.claimAndRun();
    row = await prisma.job.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe('FAILED');
    expect(row!.attempts).toBe(3);
  });
});
