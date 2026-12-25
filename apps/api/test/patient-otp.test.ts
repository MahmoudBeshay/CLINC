import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';
import { NoneSmsSender } from '../src/notifications/sms.sender';

/**
 * Patient OTP auth (docs/01-prd.md F9, docs/03-workflows.md W3, T6/T8/T10):
 * phone + 6-digit SMS OTP (hashed at rest, 5-min expiry, 5/min + 15/hour
 * request limits), JWT pair with type:'patient', lazy identity creation,
 * portal guards reject mismatched token types.
 */
const OTP_PHONE = '+201300000020';
const RATE_PHONE = '+201300000022';
const STAFF_PHONE = '+201300000021';
const LINK_BRANCH = 'otp-link-br';
const LINK_STAFF_PHONE = '+201300000025';
const LINK_PATIENT_PHONE = '+201300000030';
const STAFF_PASSWORD = 'Otp-Test-Password-1!';

describe('patient OTP auth', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let patientAccess: string;
  let linkStaffToken: string;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    // A staff account whose phone must be rejected by patient OTP login.
    await prisma.user.create({
      data: {
        fullName: 'Staff',
        phone: STAFF_PHONE,
        passwordHash: await argon2.hash(STAFF_PASSWORD),
        role: StaffRole.RECEPTIONIST,
      },
    });
    // REC + branch for the staff-registration path (P2002 regression test).
    await prisma.branch.create({ data: { id: LINK_BRANCH, name: 'OTP Link' } });
    await prisma.user.create({
      data: {
        id: 'otp-link-rec',
        fullName: 'OTP Link REC',
        phone: LINK_STAFF_PHONE,
        passwordHash: await argon2.hash(STAFF_PASSWORD),
        role: StaffRole.RECEPTIONIST,
      },
    });
    await prisma.staffAssignment.create({ data: { userId: 'otp-link-rec', branchId: LINK_BRANCH } });
    const login = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: LINK_STAFF_PHONE, password: STAFF_PASSWORD });
    expect(login.status).toBe(201);
    linkStaffToken = login.body.accessToken as string;
  });

  afterAll(async () => {
    await app.close();
  });

  const requestOtp = (phone: string) =>
    Request(app.getHttpServer()).post('/api/v1/auth/patient/otp/request').send({ phone });
  const verifyOtp = (phone: string, code: string, fullNameAr?: string) =>
    Request(app.getHttpServer())
      .post('/api/v1/auth/patient/otp/verify')
      .send(fullNameAr ? { phone, code, fullNameAr } : { phone, code });

  const latestCode = async (): Promise<string> => {
    // The none provider records what the patient "received"; the last message
    // carries the newest code. (Codes are hashed at rest — never read from DB.)
    const last = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1];
    const m = last?.text.match(/(\d{6})/);
    if (!m) throw new Error('no 6-digit code in outbox: ' + JSON.stringify(last));
    return m[1];
  };

  it('happy path: request -> code via SMS outbox -> verify -> patient JWT + profile', async () => {
    NoneSmsSender.outbox.length = 0;
    const req = await requestOtp(OTP_PHONE);
    expect(req.status).toBe(200);

    const code = await latestCode();
    const ver = await verifyOtp(OTP_PHONE, code, 'مريض تجريبي');
    expect(ver.status).toBe(201);
    expect(ver.body.data.access).toBeTruthy();
    expect(ver.body.data.refresh).toBeTruthy();
    patientAccess = ver.body.data.access;

    const me = await Request(app.getHttpServer()).get('/api/v1/me/patient').set('Authorization', `Bearer ${patientAccess}`);
    expect(me.status).toBe(200);
    expect(me.body.data.fullNameAr).toBe('مريض تجريبي');
    expect(me.body.data.mobile).toBe(OTP_PHONE);

    // Hashed at rest: the DB stores only the sha256 of the code.
    const row = await prisma.otpCode.findFirst({ where: { phone: OTP_PHONE } });
    expect(row).toBeTruthy();
    expect(row!.codeHash).not.toContain(code);
  });

  it('a staff phone is rejected by patient OTP verify (400 not_a_patient)', async () => {
    NoneSmsSender.outbox.length = 0;
    await requestOtp(STAFF_PHONE);
    const res = await verifyOtp(STAFF_PHONE, await latestCode());
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('not_a_patient');
  });

  it('staff-registered patient: OTP verify links the existing patient row (P2002 regression — no duplicate row, no 500)', async () => {
    // POST /patients creates a patient row with userId null (the portal
    // account is created lazily on first OTP login, docs/03-workflows.md W2).
    const created = await Request(app.getHttpServer())
      .post('/api/v1/patients')
      .set('Authorization', `Bearer ${linkStaffToken}`)
      .send({ fullNameAr: 'مريض مسجل من الاستقبال', mobile: LINK_PATIENT_PHONE });
    expect(created.status).toBe(201);
    const patientId = created.body.data.patient.id as string;
    expect(await prisma.patient.count({ where: { mobile: LINK_PATIENT_PHONE } })).toBe(1);

    NoneSmsSender.outbox.length = 0;
    const req = await requestOtp(LINK_PATIENT_PHONE);
    expect(req.status).toBe(200);
    const ver = await verifyOtp(LINK_PATIENT_PHONE, await latestCode());
    // The old resolveIdentity created a SECOND patient row for the
    // already-registered mobile -> P2002 unique violation -> HTTP 500.
    expect(ver.status).toBe(201);
    expect(ver.body.data.access).toBeTruthy();

    // Exactly ONE patient row, and the portal user is linked to it.
    const rows = await prisma.patient.findMany({ where: { mobile: LINK_PATIENT_PHONE } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(patientId);
    expect(rows[0].userId).toBeTruthy();
    const user = await prisma.user.findUnique({ where: { id: rows[0].userId! } });
    expect(user?.phone).toBe(LINK_PATIENT_PHONE);
    expect(user?.isPatientAccount).toBe(true);
  });

  it('6th OTP request within a minute is rate limited (5/min)', async () => {
    NoneSmsSender.outbox.length = 0;
    for (let i = 0; i < 5; i++) {
      const r = await requestOtp(RATE_PHONE);
      expect(r.status).toBe(200);
    }
    const sixth = await requestOtp(RATE_PHONE);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('otp_rate_limited');
  });

  it('a consumed code cannot be verified twice', async () => {
    NoneSmsSender.outbox.length = 0;
    await requestOtp(OTP_PHONE);
    const code = await latestCode();
    const first = await verifyOtp(OTP_PHONE, code);
    expect(first.status).toBe(201);
    const second = await verifyOtp(OTP_PHONE, code);
    expect(second.status).toBe(401);
    expect(second.body.error.code).toBe('otp_invalid');
  });

  it('5 failed attempts poison the code: the 6th (correct) code is rejected', async () => {
    NoneSmsSender.outbox.length = 0;
    await requestOtp(OTP_PHONE);
    const code = await latestCode();
    for (let i = 0; i < 5; i++) {
      const wrong = await verifyOtp(OTP_PHONE, code === '000000' ? '000001' : '000000');
      expect(wrong.status).toBe(401);
    }
    const correct = await verifyOtp(OTP_PHONE, code);
    expect(correct.status).toBe(401);
    expect(correct.body.error.code).toBe('otp_invalid');
  });

  it('a staff token is rejected on patient endpoints (type claim)', async () => {
    const staff = await prisma.user.findUnique({ where: { phone: STAFF_PHONE } });
    const login = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: STAFF_PHONE, password: STAFF_PASSWORD });
    expect(login.status).toBe(201);
    const res = await Request(app.getHttpServer())
      .get('/api/v1/me/patient')
      .set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(res.status).toBe(401);
    void staff;
  });

  it('a patient token is rejected on staff-guarded endpoints (type claim)', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches')
      .set('Authorization', `Bearer ${patientAccess}`);
    expect(res.status).toBe(401);
  });

  it('each OTP request is audited with the requesting phone (forensics for OTP spam)', async () => {
    const before = await prisma.auditLog.count({ where: { action: 'patient_otp_login.request' } });
    const res = await requestOtp(OTP_PHONE);
    expect(res.status).toBe(200);
    const rows = await prisma.auditLog.findMany({ where: { action: 'patient_otp_login.request' } });
    expect(rows.length).toBe(before + 1);
    expect(rows[rows.length - 1].after).toMatchObject({ phone: OTP_PHONE });
  });

  it('a failed OTP verify is audited with the phone (attacker identity when no user exists)', async () => {
    const before = await prisma.auditLog.count({ where: { action: 'patient_otp_login.failed' } });
    const res = await verifyOtp(OTP_PHONE, '000000');
    expect(res.status).toBe(401);
    const rows = await prisma.auditLog.findMany({ where: { action: 'patient_otp_login.failed' } });
    expect(rows.length).toBe(before + 1);
    expect(rows[rows.length - 1].after).toMatchObject({ phone: OTP_PHONE });
  });
});

describe('OTP request supersession (fixed dev codes)', () => {
  // DEV_OTP makes the code a constant, so a second request for the same phone
  // would create a second row with the SAME sha256 -> unique codeHash collision
  // (P2002 -> 500). Real-world equivalent: requesting a new code while the old
  // one is still unconsumed must invalidate the old row, not crash.
  let app: import('@nestjs/common').INestApplication;
  let prisma: import('../src/prisma/prisma.service').PrismaService;
  const req = (s: import('@nestjs/common').INestApplication) =>
    Request(s.getHttpServer());

  beforeAll(async () => {
    process.env.DEV_OTP = '123456';
    ({ app, prisma } = await createTestApp());
  });
  afterAll(async () => {
    delete process.env.DEV_OTP;
    await prisma.otpCode.deleteMany({ where: { phone: '+201500000001' } });
    await app.close();
  });

  it('a second request supersedes the previous unconsumed code', async () => {
    const phone = '+201500000001';
    const first = await req(app).post('/api/v1/auth/patient/otp/request').send({ phone });
    expect(first.status).toBe(200);
    const second = await req(app).post('/api/v1/auth/patient/otp/request').send({ phone });
    expect(second.status).toBe(200);
    // verify works against the latest row
    const login = await req(app).post('/api/v1/auth/patient/otp/verify').send({ phone, code: '123456' });
    expect(login.status).toBe(201);
  });
});
