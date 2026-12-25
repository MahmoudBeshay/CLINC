import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Patient portal API (Phase 3, Task 11; docs/01-prd.md F9, docs/06-api-design.md):
 * - GET /me/timeline (PAT): own visits, startedAt desc, cap 50 — diagnoses,
 *   prescription lines, labResults; valueText = valueNumeric != null ?
 *   String(valueNumeric) : valueText ?? ''.
 * - GET /me/invoices (PAT): own invoices desc, cap 100, with paid/balance.
 * - GET /me/notifications?limit= (PAT and staff — token `type` decides the
 *   user): own rows, unread first; default 20, max 100.
 * - POST /me/notifications/{id}/read: stamps readAt; foreign id -> 404 not_found.
 * All patient routes are 404-style self-scoped (never 403) and own-data reads
 * write NO audit rows.
 */
const STAFF_PASSWORD = 'Portal-Test-Pass-1!';
const BR_A = 'pp-branch-a';
const U = {
  baA: 'pp-usr-ba-a',
  docA: 'pp-usr-doc-a',
  p1: 'pp-usr-p1',
  p2: 'pp-usr-p2',
};
const DOCROW = 'pp-docrow-a';
// Mobiles must be unique across ALL test files (shared cms_test DB, single
// patient.mobile unique index): this suite owns the +2010960840x range.
const P = {
  1: { user: 'pp-usr-p1', id: 'pp-pat-1', phone: '+20109608401', nameAr: 'بورتال أ' },
  2: { user: 'pp-usr-p2', id: 'pp-pat-2', phone: '+20109608402', nameAr: 'بورتال ب' },
};
const STAFF_PHONES: Record<string, string> = {
  [U.baA]: '+2019973101',
  [U.docA]: '+2019973102',
};

type PortalVisit = {
  visitId: string;
  startedAt: string;
  completedAt: string | null;
  status: string;
  diagnoses: { text: string; icd10Code: string | null; isPrimary: boolean }[];
  prescription: {
    notes: string | null;
    lines: {
      medication: string;
      dose: string;
      route: string;
      frequency: string;
      duration: string;
      notes: string | null;
    }[];
  } | null;
  labResults: {
    nameAr: string;
    unit: string | null;
    valueText: string;
    enteredAt: string;
    source: string;
  }[];
};
type PortalInvoice = {
  id: string;
  status: string;
  currency: string;
  subtotal: string;
  discount: string;
  total: string;
  paid: string;
  balance: string;
  createdAt: string;
  issuedAt: string | null;
};
type PortalNotification = {
  id: string;
  type: string;
  channel: string;
  payload: unknown;
  createdAt: string;
  readAt: string | null;
};

describe('patient portal API (Phase 3, Task 11)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const staffTokens: Record<string, string> = {};
  const patientTokens: Record<string, string> = {};
  let visitId = '';
  let invoiceId = '';

  // Fixed OTP codes so the test can mint patient tokens via the real OTP flow.
  const hadDevOtp = 'DEV_OTP' in process.env;

  type Method = 'get' | 'post';
  const asStaff = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${staffTokens[who]}`);
    return body === undefined ? r : r.send(body);
  };
  const asPatient = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${patientTokens[who]}`);
    return body === undefined ? r : r.send(body);
  };

  beforeAll(async () => {
    if (!hadDevOtp) process.env.DEV_OTP = '123456';
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    // Branch (default taxRate 0 — invoice totals are exact), staff, doctor.
    // Order-independence: vitest orders files by cached durations, so this
    // file may run after seed-reset.test.ts, whose resetDatabase() seeds a
    // lab test with nameEn 'CBC' (nameEn is @unique). Remove the seeded row
    // so the fixture below can create it regardless of suite ordering.
    await prisma.labTest.deleteMany({ where: { nameEn: 'CBC' } });
    await prisma.branch.create({ data: { id: BR_A, name: 'Portal A' } });
    const mkStaff = async (id: string, role: StaffRole, branchId: string) => {
      await prisma.user.create({
        data: { id, fullName: id, phone: STAFF_PHONES[id], role, passwordHash: await argon2.hash(STAFF_PASSWORD) },
      });
      await prisma.staffAssignment.create({ data: { userId: id, branchId } });
      const res = await Request(app.getHttpServer())
        .post('/api/v1/auth/staff/login')
        .send({ phone: STAFF_PHONES[id], password: STAFF_PASSWORD });
      expect(res.status).toBe(201);
      staffTokens[id] = res.body.accessToken;
    };
    await mkStaff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await mkStaff(U.docA, StaffRole.DOCTOR, BR_A);
    await prisma.doctor.create({ data: { id: DOCROW, userId: U.docA, slotMinutes: 15 } });

    const mkPatient = async (p: typeof P[1]) => {
      await prisma.user.create({
        data: { id: p.user, fullName: p.nameAr, phone: p.phone, isPatientAccount: true },
      });
      await prisma.patient.create({
        data: { id: p.id, userId: p.user, fullNameAr: p.nameAr, mobile: p.phone, createdByBranchId: BR_A },
      });
      const req = await Request(app.getHttpServer())
        .post('/api/v1/auth/patient/otp/request')
        .send({ phone: p.phone });
      expect(req.status).toBe(200);
      const ver = await Request(app.getHttpServer())
        .post('/api/v1/auth/patient/otp/verify')
        .send({ phone: p.phone, code: '123456' });
      expect(ver.status).toBe(201);
      patientTokens[p.user] = ver.body.data.access;
    };
    await mkPatient(P[1]);
    await mkPatient(P[2]);

    // Completed visit for P1 through the staff API: walk-in -> vitals ->
    // diagnosis -> prescription save -> lab order -> result -> complete.
    const labTest = await asStaff(U.baA, 'post', '/api/v1/lab-tests', {
      nameAr: 'تحليل دم CBC',
      nameEn: 'CBC',
      price: 150,
      resultType: 'NUMERIC',
      unit: 'U/L',
    });
    expect(labTest.status).toBe(200);

    const v = await asStaff(U.baA, 'post', '/api/v1/visits', {
      patientId: P[1].id,
      doctorId: U.docA,
      branchId: BR_A,
    });
    expect(v.status).toBe(201);
    visitId = v.body.data.id as string;

    const vitalsRes = await Request(app.getHttpServer())
      .patch(`/api/v1/visits/${visitId}/vitals`)
      .set('Authorization', `Bearer ${staffTokens[U.docA]}`)
      .send({ heartRate: 72 });
    expect(vitalsRes.status).toBe(200);

    const dx = await asStaff(U.docA, 'post', `/api/v1/visits/${visitId}/diagnoses`, {
      text: 'Acute pharyngitis',
      icd10Code: 'J02.9',
      isPrimary: true,
    });
    expect(dx.status).toBe(201);

    const rx = await asStaff(U.docA, 'post', `/api/v1/visits/${visitId}/prescription`, {
      notes: 'Take with food',
      lines: [
        {
          medication: 'Amoxicillin',
          dose: '500 mg',
          route: 'Oral',
          frequency: '3x/day',
          duration: '7 days',
          notes: 'after meals',
        },
      ],
    });
    expect(rx.status).toBe(201);

    const order = await asStaff(U.docA, 'post', '/api/v1/labs/orders', {
      visitId,
      labTestId: labTest.body.data.id as string,
    });
    expect(order.status).toBe(201);
    // Entering the result notifies P1's portal user ('lab_result', in_app + sms).
    const result = await asStaff(U.docA, 'post', `/api/v1/labs/orders/${order.body.data.id}/result`, {
      valueNumeric: 12.5,
    });
    expect(result.status).toBe(201);

    const done = await asStaff(U.docA, 'post', `/api/v1/visits/${visitId}/complete`, {});
    expect(done.status).toBe(200);

    // Invoice + partial payment (branch taxRate 0 -> total = 100.00 exactly).
    const inv = await asStaff(U.baA, 'post', '/api/v1/invoices', {
      patientId: P[1].id,
      visitId,
      items: [{ description: 'استشارة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    });
    expect(inv.status).toBe(201);
    invoiceId = inv.body.data.id as string;
    const pay = await asStaff(U.baA, 'post', `/api/v1/invoices/${invoiceId}/payments`, {
      amount: 40,
      method: 'CASH',
    });
    expect(pay.status).toBe(201);
  });

  afterAll(async () => {
    if (!hadDevOtp) delete process.env.DEV_OTP;
    await app.close();
  });

  it('GET /me/timeline returns the own visit with diagnoses, prescription lines, and lab result text', async () => {
    const res = await asPatient(P[1].user, 'get', '/api/v1/me/timeline');
    expect(res.status).toBe(200);
    const visits = res.body.data.visits as PortalVisit[];
    expect(visits).toHaveLength(1);

    const v = visits[0];
    expect(v.visitId).toBe(visitId);
    expect(v.startedAt).toBeTruthy();
    expect(v.status).toBe('COMPLETED');
    expect(v.completedAt).toBeTruthy();
    expect(v.diagnoses).toEqual([
      { text: 'Acute pharyngitis', icd10Code: 'J02.9', isPrimary: true },
    ]);
    expect(v.prescription).toMatchObject({ notes: 'Take with food' });
    expect(v.prescription!.lines).toEqual([
      {
        medication: 'Amoxicillin',
        dose: '500 mg',
        route: 'Oral',
        frequency: '3x/day',
        duration: '7 days',
        notes: 'after meals',
      },
    ]);
    // valueText rule: valueNumeric 12.5 -> '12.5' (never the raw valueText column).
    expect(v.labResults).toHaveLength(1);
    expect(v.labResults[0].valueText).toBe('12.5');
    expect(v.labResults[0].nameAr).toBe('تحليل دم CBC');
    expect(v.labResults[0].unit).toBe('U/L');
    expect(v.labResults[0].enteredAt).toBeTruthy();
    expect(v.labResults[0].source).toBe('INTERNAL');

    // Second patient: own timeline is EMPTY (self-scope, no cross-patient leak).
    const other = await asPatient(P[2].user, 'get', '/api/v1/me/timeline');
    expect(other.status).toBe(200);
    expect(other.body.data.visits).toEqual([]);
  });

  it('GET /me/invoices reflects paid/balance; a second patient sees an empty list (not the first patient\'s rows)', async () => {
    const res = await asPatient(P[1].user, 'get', '/api/v1/me/invoices');
    expect(res.status).toBe(200);
    const rows = res.body.data as PortalInvoice[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: invoiceId,
      status: 'PARTIALLY_PAID',
      currency: 'EGP',
      subtotal: '100.00',
      discount: '0.00',
      total: '100.00',
      paid: '40.00',
      balance: '60.00',
    });
    expect(rows[0].createdAt).toBeTruthy();
    expect(rows[0].issuedAt).toBeTruthy(); // stamped by the first payment

    const other = await asPatient(P[2].user, 'get', '/api/v1/me/invoices');
    expect(other.status).toBe(200);
    expect(other.body.data).toEqual([]);
  });

  it('GET /me/notifications lists own rows (lab_result from the result entry); staff token returns the staff user\'s own rows', async () => {
    const res = await asPatient(P[1].user, 'get', '/api/v1/me/notifications');
    expect(res.status).toBe(200);
    const rows = res.body.data as PortalNotification[];
    // The lab result entry notified P1's user (in_app + sms rows).
    const labRows = rows.filter((r) => r.type === 'lab_result');
    expect(labRows.map((r) => r.channel).sort()).toEqual(['in_app', 'sms']);
    expect(labRows.every((r) => r.payload !== undefined)).toBe(true);

    // Own rows only: every returned id belongs to P1's user.
    const owned = await prisma.notification.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
      select: { userId: true },
    });
    expect(owned).toHaveLength(rows.length);
    expect(owned.every((n) => n.userId === P[1].user)).toBe(true);

    // limit=1 caps the page.
    const limited = await asPatient(P[1].user, 'get', '/api/v1/me/notifications?limit=1');
    expect(limited.status).toBe(200);
    expect(limited.body.data).toHaveLength(1);

    // Staff token is ALSO valid here: the token `type` decides — the staff
    // user gets their OWN rows (none for this fixture's staff user).
    const staffRes = await asStaff(U.baA, 'get', '/api/v1/me/notifications');
    expect(staffRes.status).toBe(200);
    expect(staffRes.body.data).toEqual([]);

    // No token -> 401.
    const anon = await Request(app.getHttpServer()).get('/api/v1/me/notifications');
    expect(anon.status).toBe(401);
  });

  it('POST /me/notifications/{id}/read stamps readAt (patient and staff rows); another patient\'s notification id -> 404', async () => {
    const p1Row = await prisma.notification.findFirst({
      where: { userId: P[1].user, channel: 'in_app', type: 'lab_result' },
    });
    expect(p1Row).toBeTruthy();
    // P2 fixture row (synthetic; no visit for P2 in this suite).
    const p2Row = await prisma.notification.create({
      data: {
        userId: P[2].user,
        channel: 'in_app',
        type: 'appointment_reminder',
        payload: { appointmentId: 'pp-appt-none' },
        status: 'sent',
      },
    });

    // Foreign id -> 404 not_found (never 403 — no existence leak).
    const foreign = await asPatient(P[1].user, 'post', `/api/v1/me/notifications/${p2Row.id}/read`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('not_found');
    const untouched = await prisma.notification.findUnique({ where: { id: p2Row.id } });
    expect(untouched!.readAt).toBeNull();

    // Own row -> 200 with readAt stamped (response + DB).
    const res = await asPatient(P[1].user, 'post', `/api/v1/me/notifications/${p1Row!.id}/read`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(p1Row!.id);
    expect(res.body.data.readAt).toBeTruthy();
    const db = await prisma.notification.findUnique({ where: { id: p1Row!.id } });
    expect(db!.readAt).toBeInstanceOf(Date);

    // Staff token reads a staff row (the same endpoint works for either type).
    const staffRow = await prisma.notification.create({
      data: {
        userId: U.baA,
        channel: 'in_app',
        type: 'chat_message',
        payload: { threadId: 'pp-thread-none' },
        status: 'sent',
      },
    });
    const staffRead = await asStaff(U.baA, 'post', `/api/v1/me/notifications/${staffRow.id}/read`);
    expect(staffRead.status).toBe(200);
    expect((await prisma.notification.findUnique({ where: { id: staffRow.id } }))!.readAt).toBeInstanceOf(Date);

    // Unread first: P1 now has one read row (in_app lab_result) and one unread
    // (sms lab_result) — the read row must NOT come first.
    const list = await asPatient(P[1].user, 'get', '/api/v1/me/notifications');
    const ids = (list.body.data as PortalNotification[]).map((r) => r.id);
    expect(ids.indexOf(p1Row!.id)).toBeGreaterThan(0);
  });

  it('staff tokens are rejected on patient-only portal routes (type claim)', async () => {
    expect((await asStaff(U.baA, 'get', '/api/v1/me/timeline')).status).toBe(401);
    expect((await asStaff(U.baA, 'get', '/api/v1/me/invoices')).status).toBe(401);
  });

  it('own-data portal reads write no audit rows', async () => {
    const where = { entityId: { in: [visitId, invoiceId, P[1].id, P[2].id] } };
    const before = await prisma.auditLog.count({ where });
    await asPatient(P[1].user, 'get', '/api/v1/me/timeline');
    await asPatient(P[1].user, 'get', '/api/v1/me/invoices');
    await asPatient(P[1].user, 'get', '/api/v1/me/notifications');
    const after = await prisma.auditLog.count({ where });
    expect(after).toBe(before);
  });
});
