import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { AppointmentStatus, StaffRole } from '@prisma/client';

/**
 * Open visits (Phase 2, Task 2; docs/superpowers/specs/2026-12-21-phase2-clinical-design.md):
 * - check-in (PATCH /appointments/{id}/status -> CHECKED_IN) opens an IN_PROGRESS
 *   visit atomically; the unique visit.appointment_id index guarantees one visit
 *   per appointment — a second allowed check-in is 409 visit_already_exists.
 * - walk-in (POST /visits) opens an EMPTY visit (appointmentId null): REC/BA/DOC/SA;
 *   doctor must be staff-assigned to the target branch (404 doctor_not_in_branch);
 *   target branch must be in the caller's visible branches (403 branch_forbidden);
 *   a DOCTOR may only pick themselves; audited visit.open with walk_in: true.
 * - GET /visits/{id}: DOC own visits only (else 404 visit_not_found), BA branch-scoped,
 *   SA unrestricted; audited visit.view.
 */
const PASSWORD = 'Visits-Test-Pass-1!';
const BR_A = 'vs-branch-a';
const BR_B = 'vs-branch-b';

const U = {
  sa: 'vs-user-sa',
  baA: 'vs-user-ba-a',
  docA1: 'vs-user-doc-a1',
  docA2: 'vs-user-doc-a2',
  docB1: 'vs-user-doc-b1',
  recA: 'vs-user-rec-a',
};
const D = { a1: 'vs-doc-a1', a2: 'vs-doc-a2', b1: 'vs-doc-b1' };
const PATIENT_ID = 'vs-patient-1';

describe('open visits: check-in + walk-in', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 700_000;
  let apptSeq = 0;
  let checkedInApptId = '';
  let walkInVisitId = '';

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

  const mkAppt = async (id: string) =>
    prisma.appointment.create({
      data: {
        id,
        branchId: BR_A,
        patientId: PATIENT_ID,
        doctorId: D.a1,
        slotStart: new Date(Date.now() + 3600_000 + apptSeq++ * 60_000),
        slotMinutes: 15,
        status: AppointmentStatus.SCHEDULED,
        source: 'RECEPTION',
      },
    });

  const patch = (token: string, id: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .patch(`/api/v1/appointments/${id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const postVisit = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/visits')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const getVisit = (token: string, id: string) =>
    Request(app.getHttpServer())
      .get(`/api/v1/visits/${id}`)
      .set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'Visits A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'Visits B' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.docA1, StaffRole.DOCTOR, BR_A);
    await staff(U.docA2, StaffRole.DOCTOR, BR_A);
    await staff(U.docB1, StaffRole.DOCTOR, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D.a1, userId: U.docA1, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.a2, userId: U.docA2, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.b1, userId: U.docB1, slotMinutes: 15 } });
    await prisma.patient.create({
      data: { id: PATIENT_ID, fullNameAr: 'زائر', mobile: '+201012345678' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('check-in opens an IN_PROGRESS visit for the appointment (response carries visitId)', async () => {
    const appt = await mkAppt('vs-appt-1');
    const res = await patch(tokens[U.recA], appt.id, { status: 'CHECKED_IN' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CHECKED_IN');
    // Task 12: the check-in response carries the new visit id (dashboard link).
    expect(typeof res.body.data.visitId).toBe('string');

    const visit = await prisma.visit.findUnique({ where: { appointmentId: appt.id } });
    expect(visit).toBeTruthy();
    expect(visit!.id).toBe(res.body.data.visitId);
    expect(visit!.doctorId).toBe(D.a1);
    expect(visit!.patientId).toBe(PATIENT_ID);
    expect(visit!.branchId).toBe(BR_A);
    expect(visit!.status).toBe('IN_PROGRESS');
    expect(visit!.startedAt).toBeInstanceOf(Date);
    expect(visit!.completedAt).toBeNull();
    checkedInApptId = appt.id;
  });

  it('a second allowed check-in of an appointment with an existing visit is 409 visit_already_exists', async () => {
    // CHECKED_IN -> CHECKED_IN is 422 invalid_transition (state machine); the unique-index
    // guarantee is exercised when the transition is legal again but the visit already exists.
    await prisma.appointment.update({
      where: { id: checkedInApptId },
      data: { status: AppointmentStatus.SCHEDULED },
    });
    const res = await patch(tokens[U.recA], checkedInApptId, { status: 'CHECKED_IN' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('visit_already_exists');
    expect(await prisma.visit.count({ where: { appointmentId: checkedInApptId } })).toBe(1);
  });

  it('parallel check-in race: exactly one 200, one 4xx, and exactly one visit', async () => {
    const appt = await mkAppt('vs-appt-race');
    const [r1, r2] = await Promise.all([
      patch(tokens[U.recA], appt.id, { status: 'CHECKED_IN' }),
      patch(tokens[U.recA], appt.id, { status: 'CHECKED_IN' }),
    ]);
    const codes = [r1.status, r2.status].sort((a, b) => a - b);
    expect(codes[0]).toBe(200);
    expect(codes[1]).toBeGreaterThanOrEqual(400);
    expect(codes[1]).toBeLessThan(500);
    expect(await prisma.visit.count({ where: { appointmentId: appt.id } })).toBe(1);
    const after = await prisma.appointment.findUnique({ where: { id: appt.id } });
    expect(after!.status).toBe(AppointmentStatus.CHECKED_IN);
  });

  it('walk-in opens an empty visit (appointmentId null), audited visit.open', async () => {
    const res = await postVisit(tokens[U.recA], {
      patientId: PATIENT_ID,
      doctorId: U.docA1,
      branchId: BR_A,
    });
    expect(res.status).toBe(201);
    expect(res.body.data.appointmentId).toBeNull();
    expect(res.body.data.doctorId).toBe(D.a1);
    expect(res.body.data.patientId).toBe(PATIENT_ID);
    expect(res.body.data.branchId).toBe(BR_A);
    expect(res.body.data.status).toBe('IN_PROGRESS');
    expect(res.body.data.startedAt).toBeTruthy();
    walkInVisitId = res.body.data.id;

    const row = await prisma.visit.findUnique({ where: { id: walkInVisitId } });
    expect(row).toBeTruthy();
    expect(row!.appointmentId).toBeNull();

    const audit = await prisma.auditLog.findMany({
      where: { action: 'visit.open', entityId: walkInVisitId },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0].after).toMatchObject({ walk_in: true });
  });

  it('walk-in for a branch outside the caller scope is 403 branch_forbidden', async () => {
    const res = await postVisit(tokens[U.recA], {
      patientId: PATIENT_ID,
      doctorId: U.docB1, // doctor IS assigned to branch b — the branch check must fire
      branchId: BR_B,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('branch_forbidden');
  });

  it('walk-in with a doctor not assigned to the target branch is 404 doctor_not_in_branch', async () => {
    const res = await postVisit(tokens[U.recA], {
      patientId: PATIENT_ID,
      doctorId: U.docB1, // branch-b doctor, target branch a
      branchId: BR_A,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('doctor_not_in_branch');
  });

  it('a doctor may only walk in for themselves', async () => {
    const other = await postVisit(tokens[U.docA1], {
      patientId: PATIENT_ID,
      doctorId: U.docA2,
      branchId: BR_A,
    });
    expect(other.status).toBe(403);

    const self = await postVisit(tokens[U.docA1], {
      patientId: PATIENT_ID,
      doctorId: U.docA1,
      branchId: BR_A,
    });
    expect(self.status).toBe(201);
    expect(self.body.data.doctorId).toBe(D.a1);
  });

  it('a doctor cannot check in an appointment (403, existing behavior kept)', async () => {
    const appt = await mkAppt('vs-appt-doc');
    const res = await patch(tokens[U.docA1], appt.id, { status: 'CHECKED_IN' });
    expect(res.status).toBe(403);
  });

  it('GET /visits/{id}: DOC own / BA same-branch / SA -> 200; others -> 404 visit_not_found; audited visit.view', async () => {
    const own = await getVisit(tokens[U.docA1], walkInVisitId);
    expect(own.status).toBe(200);
    expect(own.body.data.id).toBe(walkInVisitId);
    expect(own.body.data.patient.id).toBe(PATIENT_ID);
    expect(Array.isArray(own.body.data.diagnoses)).toBe(true);
    expect(Array.isArray(own.body.data.notes)).toBe(true);

    // Another doctor: 404 (no existence leak), not 403.
    const crossDoc = await getVisit(tokens[U.docA2], walkInVisitId);
    expect(crossDoc.status).toBe(404);
    expect(crossDoc.body.error.code).toBe('visit_not_found');

    // BA in the visit's branch: read.
    expect((await getVisit(tokens[U.baA], walkInVisitId)).status).toBe(200);
    // SA: unrestricted read.
    expect((await getVisit(tokens[U.sa], walkInVisitId)).status).toBe(200);
    // REC has no clinical read access.
    expect((await getVisit(tokens[U.recA], walkInVisitId)).status).toBe(403);
    // Unknown id: 404.
    const missing = await getVisit(tokens[U.sa], 'vs-visit-does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('visit_not_found');

    const views = await prisma.auditLog.findMany({
      where: { action: 'visit.view', entityId: walkInVisitId },
    });
    expect(views.length).toBeGreaterThanOrEqual(2);
  });

  it('BA cannot read a visit from another branch (branch-scoped 404)', async () => {
    // Super admin opens a branch-b walk-in visit.
    const created = await postVisit(tokens[U.sa], {
      patientId: PATIENT_ID,
      doctorId: U.docB1,
      branchId: BR_B,
    });
    expect(created.status).toBe(201);
    const cross = await getVisit(tokens[U.baA], created.body.data.id);
    expect(cross.status).toBe(404);
    expect(cross.body.error.code).toBe('visit_not_found');
  });
});

/**
 * Visit content (Phase 2, Task 3): vitals / notes / diagnoses on IN_PROGRESS visits.
 * Guard order for every mutation: visit exists (404 visit_not_found) -> status
 * COMPLETED (409 visit_completed) -> role: SUPER_ADMIN passes, DOCTOR only for
 * their own visits (else 403 visit_foreign), BA/REC 403 forbidden.
 * Adding a primary diagnosis demotes the existing primary in one transaction.
 * Vitals are range-validated (400); audit rows per action, content in `after`.
 */
describe('visit content: vitals, notes, diagnoses (in_progress only)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 800_000;
  const BR_A = 'vc-branch-a';
  const U = {
    sa: 'vc-user-sa',
    baA: 'vc-user-ba-a',
    docA1: 'vc-user-doc-a1',
    docA2: 'vc-user-doc-a2',
    recA: 'vc-user-rec-a',
  };
  const D = { a1: 'vc-doc-a1', a2: 'vc-doc-a2' };
  const PATIENT_ID = 'vc-patient-1';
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

  const req = (
    token: string,
    method: 'patch' | 'post' | 'delete',
    url: string,
    body?: Record<string, unknown>
  ) => {
    const r = Request(app.getHttpServer())
      [method](url)
      .set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };

  const auditCount = (action: string, entityId: string) =>
    prisma.auditLog.count({ where: { action, entityId } });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'VC A' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.docA1, StaffRole.DOCTOR, BR_A);
    await staff(U.docA2, StaffRole.DOCTOR, BR_A);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D.a1, userId: U.docA1, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.a2, userId: U.docA2, slotMinutes: 15 } });
    await prisma.patient.create({
      data: { id: PATIENT_ID, fullNameAr: 'محتوى', mobile: '+201098765432' },
    });

    // IN_PROGRESS visit owned by DOC-A1.
    const v = await postVisit(tokens[U.recA], { patientId: PATIENT_ID, doctorId: U.docA1, branchId: BR_A });
    expect(v.status).toBe(201);
    visitId = v.body.data.id;

    // COMPLETED visit owned by DOC-A2 (status forced via DB for this task's scope).
    const c = await postVisit(tokens[U.sa], { patientId: PATIENT_ID, doctorId: U.docA2, branchId: BR_A });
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

  it('own doctor: PATCH /visits/{id}/vitals 200, canonical keys stored, audited visit.vitals_updated', async () => {
    const res = await req(tokens[U.docA1], 'patch', `/api/v1/visits/${visitId}/vitals`, {
      temperatureC: 37.1,
      bpSystolic: 120,
      bpDiastolic: 80,
      heartRate: 72,
      weightKg: 70.5,
      heightCm: 175,
      spo2: 98,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.vitals).toEqual({
      temperatureC: 37.1,
      bpSystolic: 120,
      bpDiastolic: 80,
      heartRate: 72,
      weightKg: 70.5,
      heightCm: 175,
      spo2: 98,
    });
    const row = await prisma.visit.findUnique({ where: { id: visitId } });
    expect(row!.vitals).toMatchObject({ temperatureC: 37.1, bpSystolic: 120, spo2: 98 });
    expect(await auditCount('visit.vitals_updated', visitId)).toBe(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'visit.vitals_updated', entityId: visitId } });
    expect(audit!.after).toMatchObject({ temperatureC: 37.1 });
    expect(audit!.actorId).toBe(U.docA1);
  });

  it('own doctor: POST /visits/{id}/notes 201 (type note), audited visit.note_added with body', async () => {
    const res = await req(tokens[U.docA1], 'post', `/api/v1/visits/${visitId}/notes`, {
      type: 'note',
      body: 'Examination findings recorded',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.type).toBe('NOTE');
    expect(res.body.data.body).toBe('Examination findings recorded');
    expect(res.body.data.authorId).toBe(U.docA1);
    const row = await prisma.clinicalNote.findUnique({ where: { id: res.body.data.id } });
    expect(row!.visitId).toBe(visitId);
    expect(row!.patientId).toBe(PATIENT_ID);
    expect(await auditCount('visit.note_added', visitId)).toBe(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'visit.note_added', entityId: visitId } });
    expect(audit!.after).toMatchObject({ body: 'Examination findings recorded' });
  });

  it('own doctor: POST /visits/{id}/diagnoses 201; new primary demotes the old primary; audited', async () => {
    const first = await req(tokens[U.docA1], 'post', `/api/v1/visits/${visitId}/diagnoses`, {
      text: 'Acute bronchitis',
      icd10Code: 'J20.9',
      isPrimary: true,
    });
    expect(first.status).toBe(201);
    expect(first.body.data.isPrimary).toBe(true);

    const second = await req(tokens[U.docA1], 'post', `/api/v1/visits/${visitId}/diagnoses`, {
      text: 'Cough',
      isPrimary: true,
    });
    expect(second.status).toBe(201);

    const all = await prisma.diagnosis.findMany({ where: { visitId } });
    const byId = new Map(all.map((d) => [d.id, d]));
    expect(byId.get(first.body.data.id)!.isPrimary).toBe(false); // demoted
    expect(byId.get(second.body.data.id)!.isPrimary).toBe(true);
    expect(all.filter((d) => d.isPrimary)).toHaveLength(1);
    expect(await auditCount('visit.diagnosis_added', visitId)).toBe(2);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'visit.diagnosis_added', entityId: visitId } });
    expect(audit!.after).toMatchObject({ text: 'Acute bronchitis', icd10Code: 'J20.9' });
  });

  it('own doctor: DELETE /visits/{id}/diagnoses/{did} 200, row gone, audited visit.diagnosis_removed', async () => {
    const added = await req(tokens[U.docA1], 'post', `/api/v1/visits/${visitId}/diagnoses`, {
      text: 'Secondary cough',
    });
    expect(added.status).toBe(201);
    const res = await req(tokens[U.docA1], 'delete', `/api/v1/visits/${visitId}/diagnoses/${added.body.data.id}`);
    expect(res.status).toBe(200);
    expect(await prisma.diagnosis.count({ where: { id: added.body.data.id } })).toBe(0);
    expect(await auditCount('visit.diagnosis_removed', visitId)).toBe(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'visit.diagnosis_removed', entityId: visitId } });
    expect(audit!.before).toMatchObject({ text: 'Secondary cough' });
  });

  it('super admin: all four mutations pass (200/201)', async () => {
    const v = await req(tokens[U.sa], 'patch', `/api/v1/visits/${visitId}/vitals`, { heartRate: 74 });
    expect(v.status).toBe(200);
    expect(v.body.data.vitals.heartRate).toBe(74);
    const n = await req(tokens[U.sa], 'post', `/api/v1/visits/${visitId}/notes`, {
      type: 'note',
      body: 'SA note',
    });
    expect(n.status).toBe(201);
    const d = await req(tokens[U.sa], 'post', `/api/v1/visits/${visitId}/diagnoses`, { text: 'SA dx' });
    expect(d.status).toBe(201);
    const del = await req(tokens[U.sa], 'delete', `/api/v1/visits/${visitId}/diagnoses/${d.body.data.id}`);
    expect(del.status).toBe(200);
  });

  it('foreign doctor: all four mutations -> 403 visit_foreign', async () => {
    const v = await req(tokens[U.docA2], 'patch', `/api/v1/visits/${visitId}/vitals`, { spo2: 99 });
    expect(v.status).toBe(403);
    expect(v.body.error.code).toBe('visit_foreign');
    const n = await req(tokens[U.docA2], 'post', `/api/v1/visits/${visitId}/notes`, { type: 'note', body: 'x' });
    expect(n.status).toBe(403);
    expect(n.body.error.code).toBe('visit_foreign');
    const d = await req(tokens[U.docA2], 'post', `/api/v1/visits/${visitId}/diagnoses`, { text: 'x' });
    expect(d.status).toBe(403);
    expect(d.body.error.code).toBe('visit_foreign');
    const del = await req(tokens[U.docA2], 'delete', `/api/v1/visits/${visitId}/diagnoses/vc-nope`);
    expect(del.status).toBe(403);
    expect(del.body.error.code).toBe('visit_foreign');
  });

  it('BA and REC: all four mutations -> 403 forbidden', async () => {
    for (const who of [U.baA, U.recA]) {
      const v = await req(tokens[who], 'patch', `/api/v1/visits/${visitId}/vitals`, { spo2: 99 });
      expect(v.status).toBe(403);
      expect(v.body.error.code).toBe('forbidden');
      const n = await req(tokens[who], 'post', `/api/v1/visits/${visitId}/notes`, { type: 'note', body: 'x' });
      expect(n.status).toBe(403);
      expect(n.body.error.code).toBe('forbidden');
      const d = await req(tokens[who], 'post', `/api/v1/visits/${visitId}/diagnoses`, { text: 'x' });
      expect(d.status).toBe(403);
      expect(d.body.error.code).toBe('forbidden');
      const del = await req(tokens[who], 'delete', `/api/v1/visits/${visitId}/diagnoses/vc-nope`);
      expect(del.status).toBe(403);
      expect(del.body.error.code).toBe('forbidden');
    }
  });

  it('COMPLETED visit: all four mutations -> 409 visit_completed (status checked before role)', async () => {
    // SA would otherwise pass the role check — proves the status check comes first.
    const v = await req(tokens[U.sa], 'patch', `/api/v1/visits/${completedVisitId}/vitals`, { spo2: 99 });
    expect(v.status).toBe(409);
    expect(v.body.error.code).toBe('visit_completed');
    const n = await req(tokens[U.sa], 'post', `/api/v1/visits/${completedVisitId}/notes`, { type: 'note', body: 'x' });
    expect(n.status).toBe(409);
    expect(n.body.error.code).toBe('visit_completed');
    const d = await req(tokens[U.sa], 'post', `/api/v1/visits/${completedVisitId}/diagnoses`, { text: 'x' });
    expect(d.status).toBe(409);
    expect(d.body.error.code).toBe('visit_completed');
    const del = await req(tokens[U.sa], 'delete', `/api/v1/visits/${completedVisitId}/diagnoses/vc-nope`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('visit_completed');
  });

  it('unknown visit id -> 404 visit_not_found on the mutations', async () => {
    const res = await req(tokens[U.sa], 'patch', '/api/v1/visits/vc-visit-missing/vitals', { spo2: 99 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('visit_not_found');
  });

  it('vitals validation: out-of-range value -> 400; empty object -> 400', async () => {
    const bad = await req(tokens[U.docA1], 'patch', `/api/v1/visits/${visitId}/vitals`, {
      temperatureC: -50,
    });
    expect(bad.status).toBe(400);
    const empty = await req(tokens[U.docA1], 'patch', `/api/v1/visits/${visitId}/vitals`, {});
    expect(empty.status).toBe(400);
  });
});

/**
 * Complete visit -> lock + corrections (Phase 2, Task 4; ADR-0010):
 * - POST /visits/{id}/complete (DOC own / SA): atomically visit -> COMPLETED +
 *   completedAt, prescription.issuedAt (if a row exists), appointment -> COMPLETED
 *   (if appointmentId). Second complete -> 409 visit_completed.
 * - Lock (ADR-0010): after COMPLETED, updateVitals / addNote('note') /
 *   addDiagnosis / removeDiagnosis all return 409 visit_completed.
 * - POST /visits/{id}/corrections (DOC own / SA): allowed ONLY when COMPLETED
 *   (409 visit_in_progress while in progress); creates a ClinicalNote row of
 *   type CORRECTION attributed to the author; the ONLY clinical write allowed
 *   after the lock; audited visit.correction_added; visible through GET.
 */
describe('complete visit: lock + corrections (ADR-0010)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 900_000;
  const BR_A = 'v4-branch-a';
  const U = {
    sa: 'v4-user-sa',
    baA: 'v4-user-ba-a',
    docA1: 'v4-user-doc-a1',
    docA2: 'v4-user-doc-a2',
    recA: 'v4-user-rec-a',
  };
  const D = { a1: 'v4-doc-a1', a2: 'v4-doc-a2' };
  const PATIENT_ID = 'v4-patient-1';
  let checkedInVisitId = '';
  let prescriptionVisitId = '';
  let openVisitId = '';
  let diagnosisId = '';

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

  const completeVisit = (token: string, id: string) =>
    Request(app.getHttpServer())
      .post(`/api/v1/visits/${id}/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

  const postCorrection = (token: string, id: string, body: string) =>
    Request(app.getHttpServer())
      .post(`/api/v1/visits/${id}/corrections`)
      .set('Authorization', `Bearer ${token}`)
      .send({ body });

  const req = (
    token: string,
    method: 'patch' | 'post' | 'delete',
    url: string,
    body?: Record<string, unknown>
  ) => {
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };

  const auditCount = (action: string, entityId: string) =>
    prisma.auditLog.count({ where: { action, entityId } });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'V4 A' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.docA1, StaffRole.DOCTOR, BR_A);
    await staff(U.docA2, StaffRole.DOCTOR, BR_A);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D.a1, userId: U.docA1, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.a2, userId: U.docA2, slotMinutes: 15 } });
    await prisma.patient.create({
      data: { id: PATIENT_ID, fullNameAr: 'مكتمل', mobile: '+201055511122' },
    });

    // V1: check-in visit (has an appointment) owned by DOC-A1, with a diagnosis
    // so removeDiagnosis has a target to be rejected after the lock.
    const appt = await prisma.appointment.create({
      data: {
        id: 'v4-appt-1',
        branchId: BR_A,
        patientId: PATIENT_ID,
        doctorId: D.a1,
        slotStart: new Date(Date.now() + 3600_000),
        slotMinutes: 15,
        status: AppointmentStatus.SCHEDULED,
        source: 'RECEPTION',
      },
    });
    const checkIn = await Request(app.getHttpServer())
      .patch(`/api/v1/appointments/${appt.id}/status`)
      .set('Authorization', `Bearer ${tokens[U.recA]}`)
      .send({ status: 'CHECKED_IN' });
    expect(checkIn.status).toBe(200);
    checkedInVisitId = (await prisma.visit.findUnique({ where: { appointmentId: appt.id } }))!.id;

    const dx = await req(tokens[U.docA1], 'post', `/api/v1/visits/${checkedInVisitId}/diagnoses`, {
      text: 'Acute pharyngitis',
      isPrimary: true,
    });
    expect(dx.status).toBe(201);
    diagnosisId = dx.body.data.id;

    // V2: walk-in visit owned by DOC-A1 with a prescription row pre-created
    // (prescriptions are normally created by a later task; complete() must
    // set issuedAt on an existing row).
    const v2 = await postVisit(tokens[U.recA], {
      patientId: PATIENT_ID,
      doctorId: U.docA1,
      branchId: BR_A,
    });
    expect(v2.status).toBe(201);
    prescriptionVisitId = v2.body.data.id;
    await prisma.prescription.create({
      data: { visitId: prescriptionVisitId, doctorId: D.a1 },
    });

    // V3: walk-in visit owned by DOC-A1, left IN_PROGRESS (complete RBAC +
    // visit_in_progress correction tests).
    const v3 = await postVisit(tokens[U.recA], {
      patientId: PATIENT_ID,
      doctorId: U.docA1,
      branchId: BR_A,
    });
    expect(v3.status).toBe(201);
    openVisitId = v3.body.data.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('own doctor: POST /visits/{id}/complete -> 200; visit COMPLETED + completedAt; appointment COMPLETED; audited', async () => {
    const res = await completeVisit(tokens[U.docA1], checkedInVisitId);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('COMPLETED');
    expect(res.body.data.completedAt).toBeTruthy();

    const row = await prisma.visit.findUnique({ where: { id: checkedInVisitId } });
    expect(row!.status).toBe('COMPLETED');
    expect(row!.completedAt).toBeInstanceOf(Date);

    const appt = await prisma.visit
      .findUnique({ where: { id: checkedInVisitId }, include: { appointment: true } });
    expect(appt!.appointment).toBeTruthy();
    expect(appt!.appointment!.status).toBe(AppointmentStatus.COMPLETED);

    expect(await auditCount('visit.completed', checkedInVisitId)).toBe(1);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'visit.completed', entityId: checkedInVisitId },
    });
    expect(audit!.actorId).toBe(U.docA1);
  });

  it('LOCK: after COMPLETED, all Task-3 mutations -> 409 visit_completed', async () => {
    const v = await req(tokens[U.docA1], 'patch', `/api/v1/visits/${checkedInVisitId}/vitals`, { spo2: 99 });
    expect(v.status).toBe(409);
    expect(v.body.error.code).toBe('visit_completed');

    const n = await req(tokens[U.docA1], 'post', `/api/v1/visits/${checkedInVisitId}/notes`, {
      type: 'note',
      body: 'late note',
    });
    expect(n.status).toBe(409);
    expect(n.body.error.code).toBe('visit_completed');

    const d = await req(tokens[U.docA1], 'post', `/api/v1/visits/${checkedInVisitId}/diagnoses`, {
      text: 'late dx',
    });
    expect(d.status).toBe(409);
    expect(d.body.error.code).toBe('visit_completed');

    const del = await req(
      tokens[U.docA1],
      'delete',
      `/api/v1/visits/${checkedInVisitId}/diagnoses/${diagnosisId}`
    );
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('visit_completed');
    // Pre-existing diagnosis is untouched by the rejected delete.
    expect(await prisma.diagnosis.count({ where: { id: diagnosisId } })).toBe(1);
  });

  it('second complete -> 409 visit_completed', async () => {
    const res = await completeVisit(tokens[U.docA1], checkedInVisitId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('visit_completed');
    // SA second complete is also 409 (status beats role).
    const bySa = await completeVisit(tokens[U.sa], checkedInVisitId);
    expect(bySa.status).toBe(409);
    expect(bySa.body.error.code).toBe('visit_completed');
  });

  it('correction on an IN_PROGRESS visit -> 409 visit_in_progress (nothing created; status checked before role)', async () => {
    const res = await postCorrection(tokens[U.docA1], openVisitId, 'early correction');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('visit_in_progress');
    // Foreign doctor too: 409 (status before role), not 403 visit_foreign.
    const foreign = await postCorrection(tokens[U.docA2], openVisitId, 'early foreign correction');
    expect(foreign.status).toBe(409);
    expect(foreign.body.error.code).toBe('visit_in_progress');
    expect(await prisma.clinicalNote.count({ where: { visitId: openVisitId } })).toBe(0);
  });

  it('correction on a COMPLETED visit: foreign doctor -> 403 visit_foreign; REC -> 403 forbidden', async () => {
    const foreign = await postCorrection(tokens[U.docA2], checkedInVisitId, 'nope');
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.code).toBe('visit_foreign');
    const rec = await postCorrection(tokens[U.recA], checkedInVisitId, 'nope');
    expect(rec.status).toBe(403);
    expect(rec.body.error.code).toBe('forbidden');
  });

  it('own doctor: correction after complete -> 201; row type CORRECTION, author = doctor; audited visit.correction_added', async () => {
    const res = await postCorrection(
      tokens[U.docA1],
      checkedInVisitId,
      'The recorded weight should read 71 kg'
    );
    expect(res.status).toBe(201);
    expect(res.body.data.type).toBe('CORRECTION');
    expect(res.body.data.body).toBe('The recorded weight should read 71 kg');
    expect(res.body.data.authorId).toBe(U.docA1);

    const row = await prisma.clinicalNote.findUnique({ where: { id: res.body.data.id } });
    expect(row!.type).toBe('CORRECTION');
    expect(row!.authorId).toBe(U.docA1);
    expect(row!.visitId).toBe(checkedInVisitId);
    expect(row!.patientId).toBe(PATIENT_ID);

    expect(await auditCount('visit.correction_added', checkedInVisitId)).toBe(1);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'visit.correction_added', entityId: checkedInVisitId },
    });
    expect(audit!.actorId).toBe(U.docA1);
    expect(audit!.after).toMatchObject({ body: 'The recorded weight should read 71 kg' });
  });

  it('correction is visible through GET /visits/{id} (notes include the CORRECTION row)', async () => {
    const res = await Request(app.getHttpServer())
      .get(`/api/v1/visits/${checkedInVisitId}`)
      .set('Authorization', `Bearer ${tokens[U.docA1]}`);
    expect(res.status).toBe(200);
    const correction = res.body.data.notes.find((n: { type: string }) => n.type === 'CORRECTION');
    expect(correction).toBeTruthy();
    expect(correction.authorId).toBe(U.docA1);
    expect(correction.body).toBe('The recorded weight should read 71 kg');
  });

  it('complete on an IN_PROGRESS visit: foreign doctor -> 403 visit_foreign; REC and BA -> 403 forbidden', async () => {
    const foreign = await completeVisit(tokens[U.docA2], openVisitId);
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.code).toBe('visit_foreign');
    const rec = await completeVisit(tokens[U.recA], openVisitId);
    expect(rec.status).toBe(403);
    expect(rec.body.error.code).toBe('forbidden');
    const ba = await completeVisit(tokens[U.baA], openVisitId);
    expect(ba.status).toBe(403);
    expect(ba.body.error.code).toBe('forbidden');
    // Visit untouched.
    const row = await prisma.visit.findUnique({ where: { id: openVisitId } });
    expect(row!.status).toBe('IN_PROGRESS');
    expect(row!.completedAt).toBeNull();
  });

  it('complete with an existing prescription row sets prescription.issuedAt in the same transaction', async () => {
    const res = await completeVisit(tokens[U.docA1], prescriptionVisitId);
    expect(res.status).toBe(200);
    const visit = await prisma.visit.findUnique({ where: { id: prescriptionVisitId } });
    expect(visit!.status).toBe('COMPLETED');
    expect(visit!.completedAt).toBeInstanceOf(Date);
    const rx = await prisma.prescription.findUnique({ where: { visitId: prescriptionVisitId } });
    expect(rx!.issuedAt).toBeInstanceOf(Date);
  });

  it('super admin: complete + correction pass on their own completed flow', async () => {
    const v = await postVisit(tokens[U.sa], { patientId: PATIENT_ID, doctorId: U.docA2, branchId: BR_A });
    expect(v.status).toBe(201);
    const id = v.body.data.id;
    const c = await completeVisit(tokens[U.sa], id);
    expect(c.status).toBe(200);
    const corr = await postCorrection(tokens[U.sa], id, 'SA correction');
    expect(corr.status).toBe(201);
    expect(corr.body.data.type).toBe('CORRECTION');
    expect(corr.body.data.authorId).toBe(U.sa);
  });

  it('unknown visit id -> 404 visit_not_found on complete and corrections', async () => {
    const c = await completeVisit(tokens[U.sa], 'v4-visit-missing');
    expect(c.status).toBe(404);
    expect(c.body.error.code).toBe('visit_not_found');
    const r = await postCorrection(tokens[U.sa], 'v4-visit-missing', 'x');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('visit_not_found');
  });
});
