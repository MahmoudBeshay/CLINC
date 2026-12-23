import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';
import { NoneSmsSender } from '../src/notifications/sms.sender';

/**
 * E-prescription (Phase 2, Task 5; one prescription per visit):
 * - POST /visits/{id}/prescription: DOCTOR (own) ONLY — the matrix "Write
 *   prescriptions" is DOC-only, so SA/BA/REC all get 403 (service level), and a
 *   foreign doctor gets 403 visit_foreign. Lazy-creates the prescription row
 *   (doctorId = the visit's Doctor row) and REPLACES ALL lines on every save
 *   while IN_PROGRESS. 409 visit_completed after the lock (status before role).
 *   Audited prescription.saved with the line content in `after` (never logged).
 * - GET /visits/{id}/prescription: DOC own (else 404, no existence leak), BA
 *   branch-scoped, SA unrestricted; read is ALWAYS allowed — including on
 *   COMPLETED visits. data is null while the visit has no prescription yet.
 */
const PASSWORD = 'Rx-Test-Pass-1!';
const BR_A = 'rx-branch-a';

const U = {
  sa: 'rx-user-sa',
  baA: 'rx-user-ba-a',
  docA1: 'rx-user-doc-a1',
  docA2: 'rx-user-doc-a2',
  recA: 'rx-user-rec-a',
};
const D = { a1: 'rx-doc-a1', a2: 'rx-doc-a2' };
const PATIENT_ID = 'rx-patient-1';

describe('e-prescription: one per visit, doctor-only writes, locked after complete', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 950_000;
  let mainVisitId = '';
  let lockedVisitId = '';
  let mainRxId = '';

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

  const saveRx = (token: string, visitId: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post(`/api/v1/visits/${visitId}/prescription`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const getRx = (token: string, visitId: string) =>
    Request(app.getHttpServer())
      .get(`/api/v1/visits/${visitId}/prescription`)
      .set('Authorization', `Bearer ${token}`);

  const completeVisit = (token: string, visitId: string) =>
    Request(app.getHttpServer())
      .post(`/api/v1/visits/${visitId}/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

  const auditCount = (action: string, entityId: string) =>
    prisma.auditLog.count({ where: { action, entityId } });

  const LINE_A = {
    medication: 'Amoxicillin 500 mg',
    dose: '500 mg',
    route: 'Oral',
    frequency: 'TID',
    duration: '7 days',
    notes: 'After meals',
  };
  const LINE_B = {
    medication: 'Paracetamol 500 mg',
    dose: '500 mg',
    route: 'Oral',
    frequency: 'QID PRN',
    duration: '5 days',
  };
  const LINE_C = { medication: 'Ibuprofen 400 mg', dose: '400 mg', route: 'Oral', frequency: 'TID', duration: '3 days' };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'Rx A' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.docA1, StaffRole.DOCTOR, BR_A);
    await staff(U.docA2, StaffRole.DOCTOR, BR_A);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D.a1, userId: U.docA1, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.a2, userId: U.docA2, slotMinutes: 15 } });
    await prisma.patient.create({
      data: { id: PATIENT_ID, fullNameAr: 'وصفة', mobile: '+201044455566' },
    });

    // Main IN_PROGRESS visit owned by DOC-A1.
    const v = await postVisit(tokens[U.recA], { patientId: PATIENT_ID, doctorId: U.docA1, branchId: BR_A });
    expect(v.status).toBe(201);
    mainVisitId = v.body.data.id;

    // Second IN_PROGRESS visit owned by DOC-A1, which gets saved a prescription
    // and completed (via the real API) so the lock tests have a locked visit.
    const l = await postVisit(tokens[U.recA], { patientId: PATIENT_ID, doctorId: U.docA1, branchId: BR_A });
    expect(l.status).toBe(201);
    lockedVisitId = l.body.data.id;
    const rx = await saveRx(tokens[U.docA1], lockedVisitId, { lines: [LINE_C] });
    expect(rx.status).toBe(201);
    const c = await completeVisit(tokens[U.docA1], lockedVisitId);
    expect(c.status).toBe(200);
    expect(c.body.data.status).toBe('COMPLETED');
  });

  afterAll(async () => {
    await app.close();
  });

  it('own doctor: POST /visits/{id}/prescription with 2 lines -> 201; lazy row uses the visit doctor; audited prescription.saved', async () => {
    const res = await saveRx(tokens[U.docA1], mainVisitId, { notes: 'Finish the course', lines: [LINE_A, LINE_B] });
    expect(res.status).toBe(201);
    expect(res.body.data.visitId).toBe(mainVisitId);
    expect(res.body.data.doctorId).toBe(D.a1); // Doctor row id, not the user id
    expect(res.body.data.issuedAt).toBeNull();
    expect(res.body.data.notes).toBe('Finish the course');
    expect(res.body.data.lines).toHaveLength(2);
    expect(res.body.data.lines[0]).toMatchObject({ medication: 'Amoxicillin 500 mg', dose: '500 mg', route: 'Oral' });
    mainRxId = res.body.data.id;

    // Exactly one prescription row per visit; both lines stored.
    expect(await prisma.prescription.count({ where: { visitId: mainVisitId } })).toBe(1);
    const row = await prisma.prescription.findUnique({ where: { visitId: mainVisitId } });
    expect(row!.doctorId).toBe(D.a1);
    expect(row!.issuedAt).toBeNull();
    expect(await prisma.prescriptionLine.count({ where: { prescriptionId: mainRxId } })).toBe(2);

    expect(await auditCount('prescription.saved', mainVisitId)).toBe(1);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'prescription.saved', entityId: mainVisitId },
    });
    expect(audit!.actorId).toBe(U.docA1);
    expect(audit!.after).toMatchObject({ prescriptionId: mainRxId, notes: 'Finish the course' });
    expect((audit!.after as { lines: unknown[] }).lines).toHaveLength(2);
  });

  it('own doctor: GET /visits/{id}/prescription returns the saved lines', async () => {
    const res = await getRx(tokens[U.docA1], mainVisitId);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(mainRxId);
    expect(res.body.data.visitId).toBe(mainVisitId);
    expect(res.body.data.doctorId).toBe(D.a1);
    expect(res.body.data.lines).toHaveLength(2);
    expect(res.body.data.lines[0].medication).toBe('Amoxicillin 500 mg');
    expect(res.body.data.lines[1].medication).toBe('Paracetamol 500 mg');
  });

  it('replace lines: save 1 line -> exactly 1 line remains; the same prescription row is kept', async () => {
    const res = await saveRx(tokens[U.docA1], mainVisitId, { notes: 'Reduced plan', lines: [LINE_C] });
    expect(res.status).toBe(201);
    expect(res.body.data.id).toBe(mainRxId); // no new prescription row
    expect(res.body.data.lines).toHaveLength(1);

    expect(await prisma.prescription.count({ where: { visitId: mainVisitId } })).toBe(1);
    expect(await prisma.prescriptionLine.count({ where: { prescriptionId: mainRxId } })).toBe(1);
    const kept = await prisma.prescriptionLine.findFirst({ where: { prescriptionId: mainRxId } });
    expect(kept!.medication).toBe('Ibuprofen 400 mg');

    const get = await getRx(tokens[U.docA1], mainVisitId);
    expect(get.status).toBe(200);
    expect(get.body.data.lines).toHaveLength(1);
    expect(get.body.data.notes).toBe('Reduced plan');
  });

  it('after complete: POST -> 409 visit_completed; GET still 200 (read allowed on locked visits)', async () => {
    const post = await saveRx(tokens[U.docA1], lockedVisitId, { lines: [LINE_A] });
    expect(post.status).toBe(409);
    expect(post.body.error.code).toBe('visit_completed');
    // Nothing was written.
    expect(await prisma.prescriptionLine.count({ where: { prescriptionId: (await prisma.prescription.findUnique({ where: { visitId: lockedVisitId } }))!.id } })).toBe(1);

    const get = await getRx(tokens[U.docA1], lockedVisitId);
    expect(get.status).toBe(200);
    expect(get.body.data.lines).toHaveLength(1);
    expect(get.body.data.issuedAt).toBeTruthy(); // set by complete()
  });

  it('BA (same branch): GET -> 200 (read), POST -> 403', async () => {
    const get = await getRx(tokens[U.baA], mainVisitId);
    expect(get.status).toBe(200);
    expect(get.body.data.id).toBe(mainRxId);
    const post = await saveRx(tokens[U.baA], mainVisitId, { lines: [LINE_A] });
    expect(post.status).toBe(403);
    expect(post.body.error.code).toBe('forbidden');
  });

  it('REC: GET -> 403, POST -> 403', async () => {
    const get = await getRx(tokens[U.recA], mainVisitId);
    expect(get.status).toBe(403);
    const post = await saveRx(tokens[U.recA], mainVisitId, { lines: [LINE_A] });
    expect(post.status).toBe(403);
    expect(post.body.error.code).toBe('forbidden');
  });

  it('SA: GET -> 200 (read), POST -> 403 (matrix: write prescriptions = DOC only)', async () => {
    const get = await getRx(tokens[U.sa], mainVisitId);
    expect(get.status).toBe(200);
    expect(get.body.data.id).toBe(mainRxId);
    const post = await saveRx(tokens[U.sa], mainVisitId, { lines: [LINE_A] });
    expect(post.status).toBe(403);
    expect(post.body.error.code).toBe('forbidden');
    // Rejected SA write changed nothing.
    expect(await prisma.prescriptionLine.count({ where: { prescriptionId: mainRxId } })).toBe(1);
  });

  it('empty lines: [] -> 400', async () => {
    const res = await saveRx(tokens[U.docA1], mainVisitId, { lines: [] });
    expect(res.status).toBe(400);
    // Still exactly the 1 line from the replace test.
    expect(await prisma.prescriptionLine.count({ where: { prescriptionId: mainRxId } })).toBe(1);
  });

  it('line with a 201-char medication -> 400', async () => {
    const res = await saveRx(tokens[U.docA1], mainVisitId, {
      lines: [{ ...LINE_A, medication: 'x'.repeat(201) }],
    });
    expect(res.status).toBe(400);
  });

  it('a patient token is rejected on the rx GET by the staff guard (type claim) -> 401', async () => {
    // A REAL patient JWT is obtained through the OTP flow for a fresh phone
    // (docs/03-workflows.md W3: identity is created lazily on first verify; the
    // none SMS provider records the code in its outbox). The print page
    // (apps/web .../rx) calls this staff-guarded GET, so this pins that a
    // patient-typed token can never reach it.
    const phone = '+201044455567';
    NoneSmsSender.outbox.length = 0;
    const req = await Request(app.getHttpServer())
      .post('/api/v1/auth/patient/otp/request')
      .send({ phone });
    expect(req.status).toBe(200);
    const last = NoneSmsSender.outbox[NoneSmsSender.outbox.length - 1];
    const m = last?.text.match(/(\d{6})/);
    if (!m) throw new Error('no 6-digit code in outbox: ' + JSON.stringify(last));
    const ver = await Request(app.getHttpServer())
      .post('/api/v1/auth/patient/otp/verify')
      .send({ phone, code: m[1] });
    expect(ver.status).toBe(201);

    const res = await getRx(ver.body.data.access, mainVisitId);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });
});
