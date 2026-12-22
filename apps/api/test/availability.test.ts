import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Live availability (docs/06-api-design.md: GET /doctors/{id}/availability,
 * docs/01-prd.md F2/F3: slots from schedule, booked exclusion, 30-day window).
 * 2026-12-28 is a Monday.
 */
const PASSWORD = 'Avail-Test-Pass-1!';
const MONDAY = '2026-12-28';
// Window is [today, today+30] Cairo days (slots.service.isWithinWindow). Computed at run
// time (+45d, never drifts back in); was hardcoded '2027-01-21' and rotted.
const OUTSIDE_WINDOW = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);

describe('availability endpoint', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  const doctorUserId = 'avail-doctor-user';
  const doctorId = 'avail-doctor';

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2015${id.slice(-6)}`, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2015${id.slice(-6)}`, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'av-branch-a', name: 'A' } });
    await prisma.branch.create({ data: { id: 'av-branch-b', name: 'B' } });
    await staff('av-recept-a', StaffRole.RECEPTIONIST, 'av-branch-a');
    await staff('av-recept-b', StaffRole.RECEPTIONIST, 'av-branch-b');

    await prisma.user.create({ data: { id: doctorUserId, fullName: 'Dr Avail', phone: '+201500000099' } });
    await prisma.doctor.create({ data: { id: doctorId, userId: doctorUserId, slotMinutes: 15 } });
    await prisma.doctorBranch.create({
      data: { doctorId, branchId: 'av-branch-a', consultationFee: 300 },
    });
    // Monday 09:00-10:00 in branch A only.
    await prisma.doctorSchedule.create({
      data: { doctorId, branchId: 'av-branch-a', weekday: 1, start: '09:00', end: '10:00', breaks: '[]' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const avail = (token: string, date: string, branch?: string) =>
    Request(app.getHttpServer())
      .get(`/api/v1/doctors/${doctorUserId}/availability?date=${date}${branch ? `&branch=${branch}` : ''}`)
      .set('Authorization', `Bearer ${token}`);

  it('staff see the 4 generated slots for a scheduled weekday/branch', async () => {
    const res = await avail(tokens['av-recept-a'], MONDAY, 'av-branch-a');
    expect(res.status).toBe(200);
    const slots = res.body.data.slots;
    expect(slots).toHaveLength(4);
    expect(slots[0].start).toBe('2026-12-28T06:00:00.000Z'); // 09:00 Cairo
    expect(slots.every((s: { available: boolean }) => s.available)).toBe(true);
  });

  it('booked slots (SCHEDULED) are marked unavailable, others stay available', async () => {
    const patientUser = await prisma.user.create({
      data: { id: 'av-pat-user', fullName: 'Av Pat', phone: '+201500000098', isPatientAccount: true },
    });
    await prisma.patient.create({
      data: { id: 'av-pat', userId: patientUser.id, fullNameAr: 'أ', mobile: '+201500000098' },
    });
    await prisma.appointment.create({
      data: {
        branchId: 'av-branch-a',
        patientId: 'av-pat',
        doctorId,
        slotStart: new Date('2026-12-28T06:15:00.000Z'),
        slotMinutes: 15,
        status: 'SCHEDULED',
        source: 'RECEPTION',
      },
    });

    const res = await avail(tokens['av-recept-a'], MONDAY, 'av-branch-a');
    const slots = Object.fromEntries(res.body.data.slots.map((s: { start: string; available: boolean }) => [s.start, s.available]));
    expect(slots['2026-12-28T06:15:00.000Z']).toBe(false);
    expect(slots['2026-12-28T06:00:00.000Z']).toBe(true);
    expect(Object.values(slots).filter(Boolean)).toHaveLength(3);
  });

  it('a CANCELLED appointment frees the slot again', async () => {
    await prisma.appointment.updateMany({
      where: { doctorId, slotStart: new Date('2026-12-28T06:15:00.000Z') },
      data: { status: 'CANCELLED' },
    });
    const res = await avail(tokens['av-recept-a'], MONDAY, 'av-branch-a');
    const slots = Object.fromEntries(res.body.data.slots.map((s: { start: string; available: boolean }) => [s.start, s.available]));
    expect(slots['2026-12-28T06:15:00.000Z']).toBe(true);
  });

  it('branch B staff get 404 for a branch-A-only schedule', async () => {
    const res = await avail(tokens['av-recept-b'], MONDAY, 'av-branch-a');
    expect(res.status).toBe(404);
  });

  it('date outside the 30-day window is 422 date_out_of_window', async () => {
    const res = await avail(tokens['av-recept-a'], OUTSIDE_WINDOW, 'av-branch-a'); // today+45
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('date_out_of_window');
  });

  it('an unscheduled weekday returns an empty slot list (200)', async () => {
    const res = await avail(tokens['av-recept-a'], '2026-12-27', 'av-branch-a'); // Sunday
    expect(res.status).toBe(200);
    expect(res.body.data.slots).toEqual([]);
  });

  it('a patient token may query availability for a branch the doctor is scheduled in', async () => {
    const phone = '+201500000097';
    await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/request').send({ phone });
    const { prisma: p } = { prisma };
    const row = await p.otpCode.findFirst({ where: { phone }, orderBy: { createdAt: 'desc' } });
    // recover the code by matching the outbox through the none sender
    const { NoneSmsSender } = await import('../src/notifications/sms.sender');
    const code = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1].text.match(/(\d{6})/)?.[1];
    const ver = await Request(app.getHttpServer())
      .post('/api/v1/auth/patient/otp/verify')
      .send({ phone, code });
    expect(ver.status).toBe(201);
    void row;

    const res = await avail(ver.body.data.access, MONDAY, 'av-branch-a');
    expect(res.status).toBe(200);
    expect(res.body.data.slots).toHaveLength(4);
  });
});
