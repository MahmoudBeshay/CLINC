import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { AppointmentStatus, StaffRole } from '@prisma/client';
import { cairoDate, toCairoDayKey, addDays } from '../src/slots/cairo-tz';

/**
 * Appointment lists (docs/06-api-design.md): staff branch-scoped list + today,
 * patient self-scoped history (self-scope helper, AGENTS §D).
 */
const PASSWORD = 'List-Test-Pass-1!';

describe('appointment lists (staff branch-scoped, patient self-scoped)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2019${id.slice(-6)}`, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2019${id.slice(-6)}`, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const mk = async (n: string, branchId: string, patientUserId: string, slotStart: Date, status: AppointmentStatus = AppointmentStatus.SCHEDULED) => {
    const patientId = `ls-pat-${patientUserId}`;
    if (!(await prisma.patient.findUnique({ where: { id: patientId } }))) {
      await prisma.patient.create({
        data: { id: patientId, userId: patientUserId, fullNameAr: 'قائمة', mobile: `+2019${patientUserId.slice(-6)}` },
      });
    }
    return prisma.appointment.create({
      data: {
        id: `ls-${n}`,
        branchId,
        patientId,
        doctorId: 'ls-doc',
        slotStart,
        slotMinutes: 15,
        status,
        source: 'RECEPTION',
      },
    });
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'ls-a', name: 'A' } });
    await prisma.branch.create({ data: { id: 'ls-b', name: 'B' } });
    await staff('ls-recept-a', StaffRole.RECEPTIONIST, 'ls-a');
    await staff('ls-recept-b', StaffRole.RECEPTIONIST, 'ls-b');
    await staff('ls-super', StaffRole.SUPER_ADMIN);
    await prisma.user.create({ data: { id: 'ls-doc-user', fullName: 'Dr L', phone: '+201900000099' } });
    await prisma.doctor.create({ data: { id: 'ls-doc', userId: 'ls-doc-user', slotMinutes: 15 } });
    await prisma.user.create({
      data: { id: 'ls-pu-a', fullName: 'LP1', phone: '+201900000010', isPatientAccount: true },
    });
    await prisma.user.create({
      data: { id: 'ls-pu-b', fullName: 'LP2', phone: '+201900000011', isPatientAccount: true },
    });

    // Seed: one today in A, one in B, one later (tomorrow) in A.
    // Cairo-day-anchored (not `now + h`) so the Cairo-day assertions hold at any run time —
    // reusing the app's own tz helpers (see appointments.service today-list dayRange).
    const [ty, tm, td] = toCairoDayKey(new Date()).split('-').map(Number);
    const atNineCairo = (d: Date) => new Date(d.getTime() + 9 * 3600_000);
    await mk('a1', 'ls-a', 'ls-pu-a', atNineCairo(cairoDate(ty, tm, td))); // today 09:00 Cairo
    await mk('b1', 'ls-b', 'ls-pu-b', new Date(Date.now() + 6 * 3600_000)); // no Cairo-day expectation; branch-scoping fixture only
    await mk('a2', 'ls-a', 'ls-pu-a', atNineCairo(addDays(cairoDate(ty, tm, td), 1)), 'CANCELLED'); // tomorrow 09:00 Cairo
  });

  afterAll(async () => {
    await app.close();
  });

  it('branch A staff see only branch A appointments; branch B none of them', async () => {
    const a = await Request(app.getHttpServer()).get('/api/v1/appointments').set('Authorization', `Bearer ${tokens['ls-recept-a']}`);
    expect(a.status).toBe(200);
    const aBranches = new Set(a.body.data.map((x: { branchId: string }) => x.branchId));
    expect(aBranches.has('ls-a')).toBe(true);
    expect(aBranches.has('ls-b')).toBe(false);

    const b = await Request(app.getHttpServer()).get('/api/v1/appointments').set('Authorization', `Bearer ${tokens['ls-recept-b']}`);
    expect(b.body.data.every((x: { branchId: string }) => x.branchId === 'ls-b')).toBe(true);
  });

  it('status filter and pagination meta work', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/appointments?status=CANCELLED&page=1&per_page=10')
      .set('Authorization', `Bearer ${tokens['ls-super']}`);
    expect(res.status).toBe(200);
    expect(res.body.data.every((x: { status: string }) => x.status === 'CANCELLED')).toBe(true);
    expect(res.body.meta).toMatchObject({ page: 1 });
    expect(typeof res.body.meta.total).toBe('number');
  });

  it('GET /appointments/today returns today-Cairo appointments only, branch-scoped', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/appointments/today')
      .set('Authorization', `Bearer ${tokens['ls-recept-a']}`);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((x: { id: string }) => x.id);
    expect(ids).toContain('ls-a1'); // today 09:00 Cairo, branch A
    expect(ids).not.toContain('ls-a2'); // tomorrow 09:00 Cairo
    expect(ids).not.toContain('ls-b1'); // other branch

    // Task 12 dashboard: rows carry the doctor name (column + DOC self-filter)
    // and the linked visit id (Open-visit link for already-checked-in rows).
    const a1 = res.body.data.find((x: { id: string }) => x.id === 'ls-a1');
    expect(a1.doctor).toMatchObject({ userId: 'ls-doc-user' });
    expect(a1.doctor.user.fullName).toBe('Dr L');
    expect(a1.visit).toBeNull(); // scheduled, no visit yet
  });

  it('patient GET /me/appointments returns only own appointments (crafted patientId ignored)', async () => {
    const phone = '+201900000010';
    await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/request').send({ phone });
    const { NoneSmsSender } = await import('../src/notifications/sms.sender');
    const code = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1].text.match(/(\d{6})/)?.[1];
    const ver = await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/verify').send({ phone, code });
    const token = ver.body.data.access;

    const res = await Request(app.getHttpServer())
      .get(`/api/v1/me/appointments?patientId=ls-pat-ls-pu-b`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const mine = res.body.data;
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(mine.every((x: { id: string }) => x.id.startsWith('ls-a'))).toBe(true); // only ls-pu-a's rows
  });

  it('a different patient sees none of the first patient appointments (no IDOR leak)', async () => {
    const phone = '+201900000011';
    await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/request').send({ phone });
    const { NoneSmsSender } = await import('../src/notifications/sms.sender');
    const code = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1].text.match(/(\d{6})/)?.[1];
    const ver = await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/verify').send({ phone, code });
    const res = await Request(app.getHttpServer())
      .get('/api/v1/me/appointments')
      .set('Authorization', `Bearer ${ver.body.data.access}`);
    const ids = res.body.data.map((x: { id: string }) => x.id);
    expect(ids).toContain('ls-b1');
    expect(ids).not.toContain('ls-a1');
  });
});
