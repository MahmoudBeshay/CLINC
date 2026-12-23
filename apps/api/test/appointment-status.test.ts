import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { AppointmentStatus } from '@prisma/client';

/**
 * Appointment state machine (docs/01-prd.md F3, docs/03-workflows.md W3):
 * scheduled -> checked_in | cancelled | no_show; patient self-cancel free
 * >= 24h (boundary inclusive), staff cancel always; completed is Phase 2.
 */
const PASSWORD = 'Status-Test-Pass-1!';

describe('appointment status transitions', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  const doctorId = 'st-doc';

  const staff = async (id: string, role: import('@prisma/client').StaffRole, branchId?: string) => {
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2018${id.slice(-6)}`, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2018${id.slice(-6)}`, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const mkAppt = async (patientUserId: string, slotStart: Date, status: AppointmentStatus = AppointmentStatus.SCHEDULED) => {
    const patientId = `st-pat-${patientUserId}`;
    if (!(await prisma.patient.findUnique({ where: { id: patientId } }))) {
      await prisma.patient.create({
        data: { id: patientId, userId: patientUserId, fullNameAr: 'حالة', mobile: `+2018${patientUserId.slice(-6)}` },
      });
    }
    return prisma.appointment.create({
      data: {
        id: `st-appt-${patientUserId}-${slotStart.getTime()}`,
        branchId: 'st-branch-a',
        patientId,
        doctorId,
        slotStart,
        slotMinutes: 15,
        status,
        source: 'RECEPTION',
      },
    });
  };

  const patientToken = async (phone: string, userId: string) => {
    await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/request').send({ phone });
    const { NoneSmsSender } = await import('../src/notifications/sms.sender');
    const code = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1].text.match(/(\d{6})/)?.[1];
    const ver = await Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/verify').send({ phone, code });
    expect(ver.status).toBe(201);
    void userId;
    return ver.body.data.access;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'st-branch-a', name: 'A' } });
    await staff('st-recept-a', 'RECEPTIONIST', 'st-branch-a');
    await staff('st-doctor-a', 'DOCTOR', 'st-branch-a');
    await prisma.user.create({ data: { id: 'st-doc-user', fullName: 'Dr St', phone: '+201800000099' } });
    await prisma.doctor.create({ data: { id: doctorId, userId: 'st-doc-user', slotMinutes: 15 } });
    // Patient identities
    await prisma.user.create({
      data: { id: 'st-pu-1', fullName: 'P1', phone: '+201800000010', isPatientAccount: true },
    });
    await prisma.user.create({
      data: { id: 'st-pu-2', fullName: 'P2', phone: '+201800000011', isPatientAccount: true },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const patch = (token: string, id: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .patch(`/api/v1/appointments/${id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  it('staff may check in a scheduled appointment (audited)', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 3600_000));
    const res = await patch(tokens['st-recept-a'], appt.id, { status: 'CHECKED_IN' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CHECKED_IN');

    const row = (await prisma.auditLog.findMany({ where: { action: 'appointment_status', entityId: appt.id } }))[0];
    expect(row).toBeTruthy();
    expect(row.before).toMatchObject({ status: 'SCHEDULED' });
    expect(row.after).toMatchObject({ status: 'CHECKED_IN' });

    const ntf = await prisma.notification.findMany({
      where: { userId: 'st-pu-1', type: 'checked_in' },
    });
    expect(ntf).toHaveLength(2); // in_app + sms
  });

  it('check-in response carries the created visitId (Task 12 dashboard link)', async () => {
    const appt = await mkAppt('st-pu-2', new Date(Date.now() + 5400_000));
    const res = await patch(tokens['st-recept-a'], appt.id, { status: 'CHECKED_IN' });
    expect(res.status).toBe(200);
    expect(typeof res.body.data.visitId).toBe('string');
    const visit = await prisma.visit.findUnique({ where: { id: res.body.data.visitId } });
    expect(visit).toMatchObject({ appointmentId: appt.id, status: 'IN_PROGRESS' });
  });

  it('double check-in is 422 invalid_transition', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 7200_000), AppointmentStatus.CHECKED_IN);
    const res = await patch(tokens['st-recept-a'], appt.id, { status: 'CHECKED_IN' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('invalid_transition');
  });

  it('checked_in -> completed is rejected as Phase 2 (422 completed_in_phase2)', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 7200_000), AppointmentStatus.CHECKED_IN);
    const res = await patch(tokens['st-recept-a'], appt.id, { status: 'COMPLETED' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('completed_in_phase2');
  });

  it('staff may cancel at any time, including < 24h out', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 3600_000));
    const res = await patch(tokens['st-recept-a'], appt.id, { status: 'CANCELLED', cancelReason: 'doctor out' });
    expect(res.status).toBe(200);
    expect(res.body.data.cancelBy).toBe('st-recept-a');
    expect(res.body.data.cancelReason).toBe('doctor out');
    const ntf = await prisma.notification.findMany({
      where: { userId: 'st-pu-1', type: 'appointment_cancelled' },
    });
    expect(ntf).toHaveLength(2);
  });

  it('patient self-cancel allowed inside 24h (buffered past boundary) and rejected just before it', async () => {
    // The exact 24h±1s boundary is pinned in slots.test.ts (pure function);
    // over HTTP we use buffers so request latency cannot flip the assertion.
    const okSlot = new Date(Date.now() + 24 * 3600_000 + 120_000);
    const ok = await mkAppt('st-pu-2', okSlot);
    const okRes = await patch(await patientToken('+201800000011', 'st-pu-2'), ok.id, { status: 'CANCELLED' });
    expect(okRes.status).toBe(200);

    const tight = new Date(Date.now() + 24 * 3600_000 - 60_000);
    const tightAppt = await mkAppt('st-pu-1', tight);
    const tightRes = await patch(await patientToken('+201800000010', 'st-pu-1'), tightAppt.id, {
      status: 'CANCELLED',
    });
    expect(tightRes.status).toBe(422);
    expect(tightRes.body.error.code).toBe('cancellation_too_late');
  });

  it('a patient cannot cancel someone else appointment (404, no existence leak)', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 48 * 3600_000));
    const token2 = await patientToken('+201800000011', 'st-pu-2');
    const res = await patch(token2, appt.id, { status: 'CANCELLED' });
    expect(res.status).toBe(404);
  });

  it('a patient cannot check in / no-show (422 invalid_transition)', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 48 * 3600_000));
    const token1 = await patientToken('+201800000010', 'st-pu-1');
    const res = await patch(token1, appt.id, { status: 'CHECKED_IN' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('invalid_transition');
  });

  it('a doctor cannot change status (403) and unknown ids are 404', async () => {
    const appt = await mkAppt('st-pu-1', new Date(Date.now() + 48 * 3600_000));
    const res = await patch(tokens['st-doctor-a'], appt.id, { status: 'NO_SHOW' });
    expect(res.status).toBe(403);

    const missing = await patch(tokens['st-recept-a'], 'st-does-not-exist', { status: 'CANCELLED' });
    expect(missing.status).toBe(404);
  });
});
