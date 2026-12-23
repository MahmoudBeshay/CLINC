import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Booking (docs/01-prd.md F3, docs/05-data-model.md slot-claim index, AC3):
 * atomic claim via the partial unique index — N parallel bookings on one slot
 * yield exactly one success.
 */
const PASSWORD = 'Book-Test-Pass-1!';
const SLOT = '2026-12-28T06:00:00.000Z'; // Mon 09:00 Cairo

describe('booking with atomic slot claim', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  const doctorUserId = 'book-doc-user';
  const doctorId = 'book-doc';
  const patientUserId = 'book-pat-user';
  const patientId = 'book-pat';

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2017${id.slice(-6)}`, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2017${id.slice(-6)}`, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'bk-branch-a', name: 'A' } });
    await prisma.branch.create({ data: { id: 'bk-branch-b', name: 'B' } });
    await staff('bk-recept-a', StaffRole.RECEPTIONIST, 'bk-branch-a');
    await staff('bk-recept-b', StaffRole.RECEPTIONIST, 'bk-branch-b');

    await prisma.user.create({ data: { id: doctorUserId, fullName: 'Dr Book', phone: '+201700000099' } });
    await prisma.doctor.create({ data: { id: doctorId, userId: doctorUserId, slotMinutes: 15 } });
    await prisma.doctorBranch.create({ data: { doctorId, branchId: 'bk-branch-a', consultationFee: 250 } });
    await prisma.doctorSchedule.create({
      data: { doctorId, branchId: 'bk-branch-a', weekday: 1, start: '09:00', end: '10:00', breaks: '[]' },
    });

    await prisma.user.create({
      data: { id: patientUserId, fullName: 'Book Pat', phone: '+201700000098', isPatientAccount: true },
    });
    await prisma.patient.create({
      data: { id: patientId, userId: patientUserId, fullNameAr: 'حجز', mobile: '+201700000098' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const book = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer()).post('/api/v1/appointments').set('Authorization', `Bearer ${token}`).send(body);

  const staffBody = (overrides: Record<string, unknown> = {}) => ({
    doctorUserId,
    branchId: 'bk-branch-a',
    patientId,
    slotStart: SLOT,
    ...overrides,
  });

  it('receptionist books for a patient: 201 + notification rows + audit row', async () => {
    const res = await book(tokens['bk-recept-a'], staffBody());
    expect(res.status).toBe(201);
    const apptId = res.body.data.id;

    const rows = await prisma.notification.findMany({ where: { userId: patientUserId, type: 'booking_confirm' } });
    expect(rows.map((r) => r.channel).sort()).toEqual(['in_app', 'sms']);

    const audit = await prisma.auditLog.findMany({ where: { action: 'appointment_created', entityId: apptId } });
    expect(audit).toHaveLength(1);
    expect(audit[0].actorId).toBe('bk-recept-a');
  });

  it('a patient books their own slot: source=patient, no patientId needed', async () => {
    const phone = '+201700000097';
    await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/request').send({ phone });
    const { NoneSmsSender } = await import('../src/notifications/sms.sender');
    const code = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1].text.match(/(\d{6})/)?.[1];
    const ver = await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/verify').send({ phone, code });
    expect(ver.status).toBe(201);

    const res = await book(ver.body.data.access, {
      doctorUserId,
      branchId: 'bk-branch-a',
      slotStart: '2026-12-28T06:30:00.000Z',
    });
    expect(res.status).toBe(201);
    const appt = await prisma.appointment.findUnique({ where: { id: res.body.data.id } });
    expect(appt?.source).toBe('PATIENT');
    // The caller's own (lazily created) patient record must be the booker.
    const callerUser = await prisma.user.findUnique({ where: { phone } });
    const callerPatient = await prisma.patient.findUnique({ where: { userId: callerUser!.id } });
    expect(appt?.patientId).toBe(callerPatient!.id);
  });

  it('AC3: 10 parallel bookings on one free slot -> exactly one 201, nine 409 slot_taken', async () => {
    const freeSlot = '2026-12-28T06:45:00.000Z';
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        book(tokens['bk-recept-a'], staffBody({ slotStart: freeSlot, source: i % 2 ? 'walk_in' : 'reception' }))
      )
    );
    const codes = results.map((r) => r.status).sort();
    expect(codes.filter((s) => s === 201)).toHaveLength(1);
    expect(codes.filter((s) => s === 409)).toHaveLength(9);
    const lost = results.find((r) => r.status === 409)!;
    expect(lost.body.error.code).toBe('slot_taken');

    const rows = await prisma.appointment.findMany({ where: { doctorId, slotStart: new Date(freeSlot) } });
    expect(rows).toHaveLength(1);
  });

  it('staff cannot book into a branch outside their scope (404)', async () => {
    const res = await book(tokens['bk-recept-b'], staffBody({ branchId: 'bk-branch-a' }));
    expect(res.status).toBe(404);
  });

  it('a slot outside the 30-day window is 422 date_out_of_window', async () => {
    // Window is [today, today+30] Cairo days; computed at run time (+45d), was hardcoded '2027-01-21'.
    const outOfWindow = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
    const res = await book(tokens['bk-recept-a'], staffBody({ slotStart: `${outOfWindow}T06:00:00.000Z` }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('date_out_of_window');
  });

  it('a past slot is 422 slot_not_available', async () => {
    const res = await book(tokens['bk-recept-a'], staffBody({ slotStart: '2026-12-01T06:00:00.000Z' }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('slot_not_available');
  });
});
