import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { NotificationService } from '../src/notifications/notification.service';
import { StaffRole } from '@prisma/client';

/**
 * Lab catalog CRUD (Phase 2, Task 6; docs/01-prd.md F6, 02-roles-permissions):
 * - GET /lab-tests?search= — active only, search on nameAr/nameEn — SA/BA/DOC.
 * - POST /lab-tests + PATCH /lab-tests/{id} — SA/BA only (REC/DOC 403).
 *   Deactivation via active:false only — no delete endpoint exists.
 * - price is numeric(10,2) in the DB and serialized as a STRING in every DTO.
 * - lab_test has no branchId: the catalog is clinic-wide, so no branch scoping.
 */
const PASSWORD = 'Labs-Test-Pass-1!';
const U = {
  sa: 'lb-user-sa',
  ba: 'lb-user-ba',
  doc: 'lb-user-doc',
  rec: 'lb-user-rec',
};

describe('lab catalog CRUD', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 710_000;

  const staff = async (id: string, role: StaffRole) => {
    const phone = `+2018${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const postTest = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/lab-tests')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const patchTest = (token: string, id: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .patch(`/api/v1/lab-tests/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const list = (token: string, search?: string) => {
    const url = search ? `/api/v1/lab-tests?search=${encodeURIComponent(search)}` : '/api/v1/lab-tests';
    return Request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token}`);
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.ba, StaffRole.BRANCH_ADMIN);
    await staff(U.doc, StaffRole.DOCTOR);
    await staff(U.rec, StaffRole.RECEPTIONIST);
  });

  afterAll(async () => {
    await app.close();
  });

  it('SA creates a lab test (200, price serialized as string "12.50")', async () => {
    const res = await postTest(tokens[U.sa], {
      nameAr: 'فوسفات القلوي',
      nameEn: 'lb-alk-phos',
      price: 12.5,
      resultType: 'NUMERIC',
      unit: 'U/L',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.nameEn).toBe('lb-alk-phos');
    expect(res.body.data.nameAr).toBe('فوسفات القلوي');
    expect(res.body.data.price).toBe('12.50');
    expect(typeof res.body.data.price).toBe('string');
    expect(res.body.data.resultType).toBe('NUMERIC');
    expect(res.body.data.unit).toBe('U/L');
    expect(res.body.data.active).toBe(true);
  });

  it('BA creates a lab test (200)', async () => {
    const res = await postTest(tokens[U.ba], {
      nameAr: 'الكوليسترول الكلي',
      nameEn: 'lb-total-chol',
      price: 200,
      resultType: 'NUMERIC',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.nameEn).toBe('lb-total-chol');
    expect(res.body.data.price).toBe('200.00');
    expect(res.body.data.unit).toBeNull();
  });

  it('SA and BA patch a lab test (200/200)', async () => {
    const res = await postTest(tokens[U.ba], {
      nameAr: 'الحديد',
      nameEn: 'lb-iron',
      price: 150,
      resultType: 'NUMERIC',
    });
    expect(res.status).toBe(200);
    const id: string = res.body.data.id;

    const byBa = await patchTest(tokens[U.ba], id, { price: 175.25, unit: 'µg/dL' });
    expect(byBa.status).toBe(200);
    expect(byBa.body.data.price).toBe('175.25');
    expect(byBa.body.data.unit).toBe('µg/dL');

    const bySa = await patchTest(tokens[U.sa], id, { nameAr: 'الحديد في الدم' });
    expect(bySa.status).toBe(200);
    expect(bySa.body.data.nameAr).toBe('الحديد في الدم');
    // untouched fields are preserved
    expect(bySa.body.data.price).toBe('175.25');
    expect(bySa.body.data.unit).toBe('µg/dL');
  });

  it('REC and DOC cannot create (403)', async () => {
    for (const role of [U.rec, U.doc]) {
      const res = await postTest(tokens[role], {
        nameAr: 'ممنوع',
        nameEn: 'lb-forbidden',
        price: 1,
        resultType: 'NUMERIC',
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('REC and DOC cannot patch (403)', async () => {
    const created = await postTest(tokens[U.sa], {
      nameAr: 'الغدة',
      nameEn: 'lb-thyroid',
      price: 300,
      resultType: 'TEXT',
    });
    expect(created.status).toBe(200);
    const id: string = created.body.data.id;

    for (const role of [U.rec, U.doc]) {
      const res = await patchTest(tokens[role], id, { price: 1 });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('DOC can list tests (200)', async () => {
    const res = await list(tokens[U.doc]);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.some((t: { nameEn: string }) => t.nameEn === 'lb-alk-phos')).toBe(true);
  });

  it('search matches an Arabic substring of nameAr', async () => {
    const res = await list(tokens[U.doc], 'الكوليسترول');
    expect(res.status).toBe(200);
    const names = res.body.data.map((t: { nameEn: string }) => t.nameEn);
    expect(names).toContain('lb-total-chol');
    expect(names).not.toContain('lb-alk-phos');
  });

  it('deactivated tests (active:false) are excluded from GET results', async () => {
    const created = await postTest(tokens[U.ba], {
      nameAr: 'سكر عشوائي',
      nameEn: 'lb-rbs',
      price: 40,
      resultType: 'NUMERIC',
    });
    expect(created.status).toBe(200);
    const id: string = created.body.data.id;
    expect((await list(tokens[U.sa], 'lb-rbs')).body.data).toHaveLength(1);

    const deact = await patchTest(tokens[U.ba], id, { active: false });
    expect(deact.status).toBe(200);
    expect(deact.body.data.active).toBe(false);

    const after = await list(tokens[U.sa], 'lb-rbs');
    expect(after.body.data).toHaveLength(0);
    // the row still exists (deactivation, not delete)
    expect(await prisma.labTest.findUnique({ where: { id } })).toBeTruthy();
  });
});

/**
 * Order labs from a visit (Phase 2, Task 7; docs/01-prd.md F6, 02-roles-permissions):
 * - POST /labs/orders { visitId, labTestId } -> 201 LabOrderDto; DOCTOR (own visit)
 *   ONLY per the access matrix — SA/BA/REC all 403 forbidden.
 * - Check order: visit exists (404 visit_not_found) -> lab test active
 *   (404 lab_test_inactive) -> visit IN_PROGRESS (409 visit_completed) ->
 *   role/ownership (403 forbidden / 403 visit_foreign).
 * - orderedBy = the ordering doctor's user id (no FK in the schema — same
 *   convention as clinical_note.authorId and audit actorId).
 * - branchId on the order = the visit's branchId; audited lab.ordered.
 */
describe('lab orders from a visit', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 720_000;
  const BR_A = 'l7-branch-a';
  const U = {
    sa: 'l7-user-sa',
    ba: 'l7-user-ba',
    doc1: 'l7-user-doc1',
    doc2: 'l7-user-doc2',
    rec: 'l7-user-rec',
  };
  const D = { d1: 'l7-doc-d1', d2: 'l7-doc-d2' };
  const PATIENT_ID = 'l7-patient-1';
  const ACTIVE_TEST_ID = 'l7-test-active';
  const INACTIVE_TEST_ID = 'l7-test-inactive';
  let visitId = '';
  let completedVisitId = '';

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2018${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const postVisit = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/visits')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const order = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/labs/orders')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const auditCount = (action: string, entityId: string) =>
    prisma.auditLog.count({ where: { action, entityId } });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'L7 A' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.ba, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.doc1, StaffRole.DOCTOR, BR_A);
    await staff(U.doc2, StaffRole.DOCTOR, BR_A);
    await staff(U.rec, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D.d1, userId: U.doc1, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.d2, userId: U.doc2, slotMinutes: 15 } });
    await prisma.patient.create({
      data: { id: PATIENT_ID, fullNameAr: 'مرضى التحاليل', mobile: '+201070070070' },
    });
    await prisma.labTest.create({
      data: {
        id: ACTIVE_TEST_ID,
        nameAr: 'صورة دم',
        nameEn: 'l7-cbc',
        price: 120,
        resultType: 'NUMERIC',
      },
    });
    await prisma.labTest.create({
      data: {
        id: INACTIVE_TEST_ID,
        nameAr: 'اختبار متوقف',
        nameEn: 'l7-inactive',
        price: 10,
        resultType: 'TEXT',
        active: false,
      },
    });

    // IN_PROGRESS visit owned by DOC1.
    const v = await postVisit(tokens[U.rec], {
      patientId: PATIENT_ID,
      doctorId: U.doc1,
      branchId: BR_A,
    });
    expect(v.status).toBe(201);
    visitId = v.body.data.id;

    // COMPLETED visit owned by DOC2 (status forced via DB, same pattern as visits.test.ts).
    const c = await postVisit(tokens[U.rec], {
      patientId: PATIENT_ID,
      doctorId: U.doc2,
      branchId: BR_A,
    });
    expect(c.status).toBe(201);
    completedVisitId = c.body.data.id;
    await prisma.visit.update({
      where: { id: completedVisitId },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('DOC orders a lab on their own in_progress visit (201, LabOrderDto shape, audited lab.ordered)', async () => {
    const res = await order(tokens[U.doc1], { visitId, labTestId: ACTIVE_TEST_ID });
    expect(res.status).toBe(201);
    const dto = res.body.data;
    expect(dto.id).toBeTruthy();
    expect(dto.visitId).toBe(visitId);
    expect(dto.branchId).toBe(BR_A);
    expect(dto.labTestId).toBe(ACTIVE_TEST_ID);
    expect(dto.status).toBe('ORDERED');
    expect(dto.orderedBy).toBe(U.doc1);
    expect(dto.createdAt).toBeTruthy();
    expect(dto.test).toMatchObject({
      id: ACTIVE_TEST_ID,
      nameEn: 'l7-cbc',
      price: '120.00',
      active: true,
    });
    expect(typeof dto.test.price).toBe('string');
    expect(dto.patientName).toBe('مرضى التحاليل');
    expect(dto.result).toBeNull();

    const row = await prisma.labOrder.findUnique({ where: { id: dto.id } });
    expect(row!.visitId).toBe(visitId);
    expect(row!.branchId).toBe(BR_A);
    expect(row!.labTestId).toBe(ACTIVE_TEST_ID);
    expect(row!.status).toBe('ORDERED');
    expect(row!.orderedBy).toBe(U.doc1);

    expect(await auditCount('lab.ordered', dto.id)).toBe(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'lab.ordered', entityId: dto.id } });
    expect(audit!.actorId).toBe(U.doc1);
    expect(audit!.branchId).toBe(BR_A);
    expect(audit!.after).toMatchObject({ visitId, labTestId: ACTIVE_TEST_ID, orderedBy: U.doc1 });
  });

  it('REC, SA and BA cannot order (403 forbidden); no order row created', async () => {
    for (const who of [U.rec, U.sa, U.ba]) {
      const res = await order(tokens[who], { visitId, labTestId: ACTIVE_TEST_ID });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
    expect(await prisma.labOrder.count({ where: { visitId } })).toBe(1);
  });

  it('foreign doctor cannot order (403 visit_foreign)', async () => {
    const res = await order(tokens[U.doc2], { visitId, labTestId: ACTIVE_TEST_ID });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('visit_foreign');
    expect(await prisma.labOrder.count({ where: { visitId } })).toBe(1);
  });

  it('ordering on a completed visit -> 409 visit_completed (status checked before role)', async () => {
    // The owning doctor proves the 409; SA would otherwise fail the role check
    // (403) — a 409 here proves the status check comes first.
    const byOwner = await order(tokens[U.doc2], { visitId: completedVisitId, labTestId: ACTIVE_TEST_ID });
    expect(byOwner.status).toBe(409);
    expect(byOwner.body.error.code).toBe('visit_completed');
    const bySa = await order(tokens[U.sa], { visitId: completedVisitId, labTestId: ACTIVE_TEST_ID });
    expect(bySa.status).toBe(409);
    expect(bySa.body.error.code).toBe('visit_completed');
    expect(await prisma.labOrder.count({ where: { visitId: completedVisitId } })).toBe(0);
  });

  it('ordering an inactive lab test -> 404 lab_test_inactive', async () => {
    const res = await order(tokens[U.doc1], { visitId, labTestId: INACTIVE_TEST_ID });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('lab_test_inactive');
    expect(await prisma.labOrder.count({ where: { visitId } })).toBe(1);
  });

  it('unknown visit id -> 404 visit_not_found', async () => {
    const res = await order(tokens[U.doc1], { visitId: 'l7-visit-missing', labTestId: ACTIVE_TEST_ID });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('visit_not_found');
  });
});

/**
 * Lab work queue + result entry + patient notification (Phase 2, Task 8;
 * docs/01-prd.md F6, F10):
 * - GET /labs/queue?status=ordered|result_ready — SA and DOC see ALL branches,
 *   BA/REC see only their branch (brief's role list); ordered by createdAt asc.
 * - POST /labs/orders/{id}/result { valueNumeric?, valueText? } -> 201.
 *   Check order: 404 lab_order_not_found (unknown OR branch-invisible) ->
 *   409 lab_result_exists (order not ORDERED) -> 422 lab_result_type_mismatch
 *   (field matching test.resultType is required).
 * - Entry notifies the patient's portal user (patient.userId) with type
 *   'lab_result' (in_app + sms rows); a patient without a portal account gets
 *   zero notification rows. Audited lab.result_entered (patient id only —
 *   never the clinical values).
 */
describe('lab work queue + result entry (Task 8)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 730_000;
  const BR_A = 'l8-branch-a';
  const BR_B = 'l8-branch-b';
  const U = {
    sa: 'l8-user-sa',
    baA: 'l8-user-ba-a',
    baB: 'l8-user-ba-b',
    recA: 'l8-user-rec-a',
    recB: 'l8-user-rec-b',
    docA: 'l8-user-doc-a',
    docB: 'l8-user-doc-b',
  };
  const PORTAL_USER = 'l8-user-patient-portal';
  const PORTAL_PHONE = '+201080080081';
  const PATIENT_PORTAL = 'l8-patient-portal';
  const PATIENT_NO_PORTAL = 'l8-patient-nop';
  const T_NUM = 'l8-test-numeric';
  const T_TEXT = 'l8-test-text';
  let visitA = '';
  let visitB = '';
  let orderA = ''; // branch A, NUMERIC, patient WITH portal account
  let orderA2 = ''; // branch A, NUMERIC (mismatch fixture), portal patient
  let orderB = ''; // branch B, TEXT, patient WITHOUT portal account

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2018${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const postVisit = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/visits')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const postOrder = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/labs/orders')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const queue = (token: string, status: string) =>
    Request(app.getHttpServer())
      .get(`/api/v1/labs/queue?status=${status}`)
      .set('Authorization', `Bearer ${token}`);

  const enterResult = (token: string, orderId: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post(`/api/v1/labs/orders/${orderId}/result`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'L8 A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'L8 B' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.baB, StaffRole.BRANCH_ADMIN, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await staff(U.recB, StaffRole.RECEPTIONIST, BR_B);
    await staff(U.docA, StaffRole.DOCTOR, BR_A);
    await staff(U.docB, StaffRole.DOCTOR, BR_B);
    await prisma.doctor.create({ data: { id: 'l8-doc-a', userId: U.docA, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: 'l8-doc-b', userId: U.docB, slotMinutes: 15 } });
    // Patient WITH a portal account: user row isPatientAccount:true, phone = patient.mobile.
    await prisma.user.create({
      data: { id: PORTAL_USER, fullName: 'مستخدم البوابة', phone: PORTAL_PHONE, isPatientAccount: true },
    });
    await prisma.patient.create({
      data: { id: PATIENT_PORTAL, userId: PORTAL_USER, fullNameAr: 'مرضى البوابة', mobile: PORTAL_PHONE },
    });
    // Patient WITHOUT a portal account (no user row).
    await prisma.patient.create({
      data: { id: PATIENT_NO_PORTAL, fullNameAr: 'مرضى بدون بوابة', mobile: '+201080080082' },
    });
    await prisma.labTest.create({
      data: { id: T_NUM, nameAr: 'هيموغلوبين', nameEn: 'l8-hemoglobin', price: 90, resultType: 'NUMERIC', unit: 'g/dL' },
    });
    await prisma.labTest.create({
      data: { id: T_TEXT, nameAr: 'مظهر عام', nameEn: 'l8-general-appearance', price: 10, resultType: 'TEXT' },
    });

    const va = await postVisit(tokens[U.recA], { patientId: PATIENT_PORTAL, doctorId: U.docA, branchId: BR_A });
    expect(va.status).toBe(201);
    visitA = va.body.data.id;
    const vb = await postVisit(tokens[U.recB], { patientId: PATIENT_NO_PORTAL, doctorId: U.docB, branchId: BR_B });
    expect(vb.status).toBe(201);
    visitB = vb.body.data.id;

    const oa = await postOrder(tokens[U.docA], { visitId: visitA, labTestId: T_NUM });
    expect(oa.status).toBe(201);
    orderA = oa.body.data.id;
    const oa2 = await postOrder(tokens[U.docA], { visitId: visitA, labTestId: T_NUM });
    expect(oa2.status).toBe(201);
    orderA2 = oa2.body.data.id;
    const ob = await postOrder(tokens[U.docB], { visitId: visitB, labTestId: T_TEXT });
    expect(ob.status).toBe(201);
    orderB = ob.body.data.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('queue: BA-A sees only branch-A ORDERED labs (test + patientName); branch B invisible; createdAt order', async () => {
    const res = await queue(tokens[U.baA], 'ordered');
    expect(res.status).toBe(200);
    const ids = res.body.data.map((o: { id: string }) => o.id);
    expect(ids).toContain(orderA);
    expect(ids).toContain(orderA2);
    expect(ids).not.toContain(orderB);
    expect(ids.indexOf(orderA)).toBeLessThan(ids.indexOf(orderA2)); // oldest first

    const dto = res.body.data.find((o: { id: string }) => o.id === orderA)!;
    expect(dto.test).toMatchObject({
      id: T_NUM,
      nameEn: 'l8-hemoglobin',
      price: '90.00',
      resultType: 'NUMERIC',
      unit: 'g/dL',
    });
    expect(typeof dto.test.price).toBe('string');
    expect(dto.patientName).toBe('مرضى البوابة');
    expect(dto.result).toBeNull();
  });

  it('queue: REC is branch-scoped too; SA and DOC see all branches', async () => {
    const byRec = await queue(tokens[U.recA], 'ordered');
    expect(byRec.status).toBe(200);
    const recIds = byRec.body.data.map((o: { id: string }) => o.id);
    expect(recIds).toContain(orderA);
    expect(recIds).not.toContain(orderB);

    const bySa = await queue(tokens[U.sa], 'ordered');
    expect(bySa.status).toBe(200);
    const saIds = bySa.body.data.map((o: { id: string }) => o.id);
    expect(saIds).toContain(orderA);
    expect(saIds).toContain(orderB);

    const byDoc = await queue(tokens[U.docA], 'ordered');
    expect(byDoc.status).toBe(200);
    // DOC sees all branches (brief's role list: DOC all).
    expect(byDoc.body.data.map((o: { id: string }) => o.id)).toContain(orderB);
  });

  it('entry: REC of another branch gets 404 (branch-invisible = not found)', async () => {
    const res = await enterResult(tokens[U.recB], orderA, { valueNumeric: 1 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('lab_order_not_found');
    expect(await prisma.labResult.count({ where: { labOrderId: orderA } })).toBe(0);
  });

  it('entry: type mismatch (valueText on a NUMERIC test) -> 422 lab_result_type_mismatch, nothing written', async () => {
    const res = await enterResult(tokens[U.baA], orderA, { valueText: 'not a number' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('lab_result_type_mismatch');
    const row = await prisma.labOrder.findUnique({ where: { id: orderA } });
    expect(row!.status).toBe('ORDERED');
    expect(await prisma.labResult.count({ where: { labOrderId: orderA } })).toBe(0);
  });

  it('entry: numeric on NUMERIC -> 201, LabResult row, order RESULT_READY, patient notified, audited', async () => {
    const res = await enterResult(tokens[U.baA], orderA, { valueNumeric: 12.5 });
    expect(res.status).toBe(201);
    const dto = res.body.data;
    expect(dto.status).toBe('RESULT_READY');
    expect(dto.result).toMatchObject({
      valueNumeric: '12.50',
      valueText: null,
      enteredBy: U.baA,
      source: 'INTERNAL',
    });
    expect(typeof dto.result.valueNumeric).toBe('string');
    expect(dto.result.enteredAt).toBeTruthy();

    const row = await prisma.labOrder.findUnique({ where: { id: orderA } });
    expect(row!.status).toBe('RESULT_READY');
    const resultRow = await prisma.labResult.findUnique({ where: { labOrderId: orderA } });
    expect(resultRow!.valueText).toBeNull();
    expect(resultRow!.source).toBe('INTERNAL');

    // Notification: in_app + sms rows for the patient's portal user, type lab_result.
    const ntfy = await prisma.notification.findMany({ where: { userId: PORTAL_USER, type: 'lab_result' } });
    expect(ntfy.map((r) => r.channel).sort()).toEqual(['in_app', 'sms']);
    expect(ntfy[0].payload).toMatchObject({ labOrderId: orderA, testNameEn: 'l8-hemoglobin', unit: 'g/dL' });

    // Audit: lab.result_entered, patient id allowed in `after`, no clinical values.
    const audit = await prisma.auditLog.findFirst({ where: { action: 'lab.result_entered', entityId: orderA } });
    expect(audit).toBeTruthy();
    expect(audit!.actorId).toBe(U.baA);
    expect(audit!.branchId).toBe(BR_A);
    expect(audit!.after).toMatchObject({ patientId: PATIENT_PORTAL });

    // The queue reflects the new state.
    const ready = await queue(tokens[U.baA], 'result_ready');
    expect(ready.body.data.map((o: { id: string }) => o.id)).toContain(orderA);
    const still = await queue(tokens[U.baA], 'ordered');
    expect(still.body.data.map((o: { id: string }) => o.id)).not.toContain(orderA);
  });

  it('entry: second entry on the same order -> 409 lab_result_exists', async () => {
    const res = await enterResult(tokens[U.sa], orderA, { valueNumeric: 99 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('lab_result_exists');
    expect(await prisma.labResult.count({ where: { labOrderId: orderA } })).toBe(1);
  });

  it('entry: TEXT on a TEXT test by BA-B -> 201; no portal account -> zero notification rows', async () => {
    const before = await prisma.notification.count({ where: { type: 'lab_result' } });
    const res = await enterResult(tokens[U.baB], orderB, { valueText: 'مظهر عام: طبيعي' });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('RESULT_READY');
    expect(res.body.data.result).toMatchObject({ valueNumeric: null, valueText: 'مظهر عام: طبيعي' });
    const row = await prisma.labOrder.findUnique({ where: { id: orderB } });
    expect(row!.status).toBe('RESULT_READY');
    expect(await prisma.notification.count({ where: { type: 'lab_result' } })).toBe(before);
    // The branch-a portal patient must not be spammed by a branch-b entry either.
    expect(await prisma.notification.count({ where: { userId: PORTAL_USER, type: 'lab_result' } })).toBe(2);
  });

  it('entry succeeds best-effort when notification fails (row + status + audit persisted, still 201)', async () => {
    const notifier = app.get(NotificationService);
    const original = notifier.notify.bind(notifier);
    // Test-only patch on the singleton instance (cast via unknown: simulating a
    // gateway failure; `typeof original` keeps the signature honest).
    const patch = notifier as unknown as { notify: typeof original };
    patch.notify = async () => {
      throw new Error('sms gateway down');
    };
    try {
      const res = await enterResult(tokens[U.baA], orderA2, { valueNumeric: 3.25 });
      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe('RESULT_READY');
    } finally {
      patch.notify = original;
    }

    const row = await prisma.labOrder.findUnique({ where: { id: orderA2 } });
    expect(row!.status).toBe('RESULT_READY');
    expect(await prisma.labResult.count({ where: { labOrderId: orderA2 } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'lab.result_entered', entityId: orderA2 } })).toBe(1);
    // The failing notify threw before writing anything — no partial rows.
    expect(await prisma.notification.count({ where: { userId: PORTAL_USER, type: 'lab_result' } })).toBe(2);
  });
});
