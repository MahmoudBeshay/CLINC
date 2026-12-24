import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

const PASSWORD = 'Rbac-Test-Password-1!';

describe('RBAC + branch scoping (Phase 0)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};

  const createUser = async (id: string, role: StaffRole, branchId?: string) => {
    const passwordHash = await argon2.hash(PASSWORD);
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2012${id.slice(-6)}`, passwordHash, role },
    });
    if (branchId) {
      await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    }
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2012${id.slice(-6)}`, password: PASSWORD });
    expect(res.status).toBe(201);
    tokens[id] = res.body.accessToken;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    await prisma.branch.create({ data: { id: 'branch-a', name: 'Branch A' } });
    await prisma.branch.create({ data: { id: 'branch-b', name: 'Branch B' } });

    await createUser('ra-super-admin', StaffRole.SUPER_ADMIN);
    await createUser('ra-branch-admin-a', StaffRole.BRANCH_ADMIN, 'branch-a');
    await createUser('ra-branch-admin-b', StaffRole.BRANCH_ADMIN, 'branch-b');
    await createUser('ra-doctor-01', StaffRole.DOCTOR, 'branch-a');
    await createUser('ra-recept-01', StaffRole.RECEPTIONIST, 'branch-a');
  });

  afterAll(async () => {
    await app.close();
  });

  const getBranches = (who: string) =>
    Request(app.getHttpServer()).get('/api/v1/admin/branches').set('Authorization', `Bearer ${tokens[who]}`);

  // docs/02-roles-permissions.md: "Manage branches" = super_admin only;
  // branch admins may LIST their own branch (view reports/B rows rely on it).
  it('role sweep: only super_admin and branch_admin may list branches; others get 403', async () => {
    expect((await getBranches('ra-super-admin')).status).toBe(200);
    expect((await getBranches('ra-branch-admin-a')).status).toBe(200);

    for (const who of ['ra-doctor-01', 'ra-recept-01']) {
      const res = await getBranches(who);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('auth required: no token -> 401, bad token -> 401', async () => {
    expect((await Request(app.getHttpServer()).get('/api/v1/admin/branches')).status).toBe(401);
    const bad = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches')
      .set('Authorization', 'Bearer not-a-jwt');
    expect(bad.status).toBe(401);
  });

  it('branch scoping: branch admin sees only their own branch; super admin sees all', async () => {
    const a = await getBranches('ra-branch-admin-a');
    expect(a.status).toBe(200);
    expect(a.body.data.map((b: { id: string }) => b.id)).toEqual(['branch-a']);

    const superRes = await getBranches('ra-super-admin');
    // Superset check: other suites share cms_test and may add branches (e.g. auth's test-branch).
    const superIds = superRes.body.data.map((b: { id: string }) => b.id);
    expect(superIds).toContain('branch-a');
    expect(superIds).toContain('branch-b');
  });

  it('cross-branch isolation: branch A admin gets 403 on branch B detail', async () => {
    const denied = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches/branch-b')
      .set('Authorization', `Bearer ${tokens['ra-branch-admin-a']}`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('forbidden');

    const ok = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches/branch-b')
      .set('Authorization', `Bearer ${tokens['ra-super-admin']}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.id).toBe('branch-b');
  });

  it('unknown branch id -> 404 (not 500, no information leak)', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches/does-not-exist')
      .set('Authorization', `Bearer ${tokens['ra-super-admin']}`);
    expect(res.status).toBe(404);
  });
});

/**
 * RBAC + branch sweep over every clinical endpoint (Phase 2, Task 10;
 * docs/02-roles-permissions.md + design rulings). Every row asserts the status
 * the implementation + the Phase-2 feature tests already pin (visits.test.ts,
 * prescriptions.test.ts, labs.test.ts, timeline.test.ts) — expectation class:
 * allowed -> 2xx/400/404/409 (never 403); denied -> 403 or 404.
 *
 * Branch-isolation rulings, per endpoint (NOT one blanket rule):
 * - BA-B against a branch-a visit READ (GET visit / GET rx) -> 404 (branch-
 *   invisible = not found, no existence leak).
 * - DOC-B against a branch-a visit: the ownership check runs FIRST and returns
 *   404 visit_not_found on the READS (pinned by visits.test.ts "Another doctor:
 *   404, not 403"); the MUTATIONS and the rx WRITE return 403 visit_foreign.
 * - BA-B against branch-a visit MUTATIONS / rx WRITE -> 403 forbidden (the
 *   mutation guards have no branch check — the role check rejects BAs first).
 * - DOC-B against a branch-a patient's timeline -> 200 (cross-branch doctor
 *   read is BY DESIGN, docs/02 notes); BA-B -> 404 patient_not_found (patient
 *   only reachable via branch A).
 * - DOC-B against a branch-a lab order result entry -> 409 (not 404): SA/DOC
 *   see ALL branches in the queue/result lookup (Task 8 ruling, labs.test.ts).
 */
describe('RBAC + branch sweep: clinical endpoints (Phase 2)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 960_000;

  const BR_A = 'rs-branch-a';
  const BR_B = 'rs-branch-b';
  const U = { sa: 'rs-user-sa', baA: 'rs-user-ba-a', baB: 'rs-user-ba-b', recA: 'rs-user-rec-a' };
  const DOC_A1 = 'rs-user-doc-a1';
  const DOC_A2 = 'rs-user-doc-a2';
  const DOC_B = 'rs-user-doc-b';
  const D = { a1: 'rs-docrow-a1', a2: 'rs-docrow-a2', b: 'rs-docrow-b' };
  const PATIENT_ID = 'rs-patient-1';
  const CATALOG_ID = 'rs-catalog-1';
  let openVisitId = ''; // IN_PROGRESS, branch A, owned by DOC-A1
  let finalVisitId = ''; // IN_PROGRESS -> COMPLETED mid-sweep, branch A, owned by DOC-A1
  let branchBVisitId = ''; // IN_PROGRESS, branch B, owned by DOC-B
  let orderA = ''; // branch-A ORDERED lab order (NUMERIC)
  let orderB = ''; // branch-B ORDERED lab order
  let saDxId = '';
  let docDxId = '';

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2018${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    expect(res.status).toBe(201);
    tokens[id] = res.body.accessToken;
  };

  type Method = 'get' | 'post' | 'patch' | 'delete';
  const call = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${tokens[who]}`);
    return body === undefined ? r : r.send(body);
  };
  const row = async (
    who: string,
    method: Method,
    url: string,
    body: Record<string, unknown> | undefined,
    status: number,
    code?: string
  ) => {
    const res = await call(who, method, url, body);
    expect(res.status, `${who} -> ${method.toUpperCase()} ${url}`).toBe(status);
    if (code) expect(res.body.error.code, `${who} code -> ${method.toUpperCase()} ${url}`).toBe(code);
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    await prisma.branch.create({ data: { id: BR_A, name: 'Sweep A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'Sweep B' } });

    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.baB, StaffRole.BRANCH_ADMIN, BR_B);
    await staff(DOC_A1, StaffRole.DOCTOR, BR_A);
    await staff(DOC_A2, StaffRole.DOCTOR, BR_A);
    await staff(DOC_B, StaffRole.DOCTOR, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D.a1, userId: DOC_A1, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.a2, userId: DOC_A2, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D.b, userId: DOC_B, slotMinutes: 15 } });
    // Creator branch A: reachable for BA-A only (no branch-B appointment).
    await prisma.patient.create({
      data: { id: PATIENT_ID, fullNameAr: 'سويت', mobile: '+201096000001', createdByBranchId: BR_A },
    });
    await prisma.labTest.create({
      data: { id: CATALOG_ID, nameAr: 'تحليل سويت', nameEn: 'rs-sweep-cbc', price: 100, resultType: 'NUMERIC', unit: 'U/L' },
    });

    const walkIn = (who: string, doctorUserId: string, branchId: string) =>
      call(who, 'post', '/api/v1/visits', { patientId: PATIENT_ID, doctorId: doctorUserId, branchId });

    const v1 = await walkIn(U.recA, DOC_A1, BR_A);
    expect(v1.status).toBe(201);
    openVisitId = v1.body.data.id;

    const v2 = await walkIn(U.sa, DOC_A1, BR_A);
    expect(v2.status).toBe(201);
    finalVisitId = v2.body.data.id;

    const vb = await walkIn(DOC_B, DOC_B, BR_B);
    expect(vb.status).toBe(201);
    branchBVisitId = vb.body.data.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /visits (walk-in): SA/BA/REC/DOC-self -> 201; doctor-for-other -> 403; branch-a from BA-B/DOC-B -> 403 branch_forbidden', async () => {
    const bodyA = { patientId: PATIENT_ID, doctorId: DOC_A1, branchId: BR_A };
    await row(U.sa, 'post', '/api/v1/visits', bodyA, 201);
    await row(U.baA, 'post', '/api/v1/visits', bodyA, 201);
    await row(U.recA, 'post', '/api/v1/visits', bodyA, 201);
    await row(DOC_A1, 'post', '/api/v1/visits', bodyA, 201); // self
    await row(DOC_A2, 'post', '/api/v1/visits', { ...bodyA, doctorId: DOC_A2 }, 201); // self
    await row(DOC_A1, 'post', '/api/v1/visits', { ...bodyA, doctorId: DOC_A2 }, 403, 'forbidden'); // not self
    await row(U.baB, 'post', '/api/v1/visits', bodyA, 403, 'branch_forbidden');
    await row(DOC_B, 'post', '/api/v1/visits', bodyA, 403, 'branch_forbidden');
  });

  it('GET /visits/{id}: SA/BA-A/DOC-own -> 200; foreign doctors -> 404 (no existence leak); BA-B -> 404; REC -> 403', async () => {
    const url = `/api/v1/visits/${openVisitId}`;
    await row(U.sa, 'get', url, undefined, 200);
    await row(U.baA, 'get', url, undefined, 200);
    await row(DOC_A1, 'get', url, undefined, 200);
    // Ownership check runs first and 404s — pinned by visits.test.ts ("Another
    // doctor: 404, not 403"); DOC-B's branch scope would also 404 after it.
    await row(DOC_A2, 'get', url, undefined, 404, 'visit_not_found');
    await row(DOC_B, 'get', url, undefined, 404, 'visit_not_found');
    await row(U.baB, 'get', url, undefined, 404, 'visit_not_found');
    await row(U.recA, 'get', url, undefined, 403, 'forbidden');
  });

  it('PATCH /visits/{id}/vitals: SA/DOC-own -> 200; BA(A/B)/REC -> 403; foreign DOC(A/B) -> 403 visit_foreign', async () => {
    const url = `/api/v1/visits/${openVisitId}/vitals`;
    const body = { spo2: 98 };
    await row(U.sa, 'patch', url, body, 200);
    await row(DOC_A1, 'patch', url, body, 200);
    await row(U.baA, 'patch', url, body, 403, 'forbidden');
    // No branch check in the mutation guard — the role check rejects the BA first.
    await row(U.baB, 'patch', url, body, 403, 'forbidden');
    await row(U.recA, 'patch', url, body, 403, 'forbidden');
    await row(DOC_A2, 'patch', url, body, 403, 'visit_foreign');
    await row(DOC_B, 'patch', url, body, 403, 'visit_foreign');
  });

  it('POST /visits/{id}/notes: SA/DOC-own -> 201; BA(A/B)/REC -> 403; foreign DOC(A/B) -> 403 visit_foreign', async () => {
    const url = `/api/v1/visits/${openVisitId}/notes`;
    const body = { type: 'note', body: 'sweep note' };
    await row(U.sa, 'post', url, body, 201);
    await row(DOC_A1, 'post', url, body, 201);
    await row(U.baA, 'post', url, body, 403, 'forbidden');
    await row(U.baB, 'post', url, body, 403, 'forbidden');
    await row(U.recA, 'post', url, body, 403, 'forbidden');
    await row(DOC_A2, 'post', url, body, 403, 'visit_foreign');
    await row(DOC_B, 'post', url, body, 403, 'visit_foreign');
  });

  it('POST /visits/{id}/diagnoses: SA/DOC-own -> 201; BA(A/B)/REC -> 403; foreign DOC(A/B) -> 403 visit_foreign', async () => {
    const url = `/api/v1/visits/${openVisitId}/diagnoses`;
    const bySa = await call(U.sa, 'post', url, { text: 'Sweep dx (SA)' });
    expect(bySa.status).toBe(201);
    saDxId = bySa.body.data.id;
    const byDoc = await call(DOC_A1, 'post', url, { text: 'Sweep dx (DOC)' });
    expect(byDoc.status).toBe(201);
    docDxId = byDoc.body.data.id;
    await row(U.baA, 'post', url, { text: 'nope' }, 403, 'forbidden');
    await row(U.baB, 'post', url, { text: 'nope' }, 403, 'forbidden');
    await row(U.recA, 'post', url, { text: 'nope' }, 403, 'forbidden');
    await row(DOC_A2, 'post', url, { text: 'nope' }, 403, 'visit_foreign');
    await row(DOC_B, 'post', url, { text: 'nope' }, 403, 'visit_foreign');
  });

  it('DELETE /visits/{id}/diagnoses/{did}: SA/DOC-own -> 200; BA(A/B)/REC -> 403; foreign DOC(A/B) -> 403 visit_foreign', async () => {
    const url = (dxId: string) => `/api/v1/visits/${openVisitId}/diagnoses/${dxId}`;
    // Denied rows first (the role check fires before the diagnosis lookup).
    await row(U.baA, 'delete', url(docDxId), undefined, 403, 'forbidden');
    await row(U.baB, 'delete', url(docDxId), undefined, 403, 'forbidden');
    await row(U.recA, 'delete', url(docDxId), undefined, 403, 'forbidden');
    await row(DOC_A2, 'delete', url(docDxId), undefined, 403, 'visit_foreign');
    await row(DOC_B, 'delete', url(docDxId), undefined, 403, 'visit_foreign');
    await row(DOC_A1, 'delete', url(docDxId), undefined, 200);
    await row(U.sa, 'delete', url(saDxId), undefined, 200);
  });

  it('POST /visits/{id}/prescription: DOC-own ONLY -> 201; SA/BA(A/B)/REC -> 403; foreign DOC(A/B) -> 403 visit_foreign', async () => {
    const url = `/api/v1/visits/${openVisitId}/prescription`;
    const body = { lines: [{ medication: 'Sweep med', dose: '10 mg', route: 'Oral', frequency: 'TID', duration: '3 days' }] };
    await row(DOC_A1, 'post', url, body, 201);
    await row(U.sa, 'post', url, body, 403, 'forbidden');
    await row(U.baA, 'post', url, body, 403, 'forbidden');
    // No branch check in the write guard — non-DOCs are rejected by role first.
    await row(U.baB, 'post', url, body, 403, 'forbidden');
    await row(U.recA, 'post', url, body, 403, 'forbidden');
    await row(DOC_A2, 'post', url, body, 403, 'visit_foreign');
    await row(DOC_B, 'post', url, body, 403, 'visit_foreign');
  });

  it('GET /visits/{id}/prescription: SA/BA-A/DOC-own -> 200; foreign doctors + BA-B -> 404; REC -> 403', async () => {
    const url = `/api/v1/visits/${openVisitId}/prescription`;
    await row(U.sa, 'get', url, undefined, 200);
    await row(U.baA, 'get', url, undefined, 200);
    await row(DOC_A1, 'get', url, undefined, 200);
    await row(DOC_A2, 'get', url, undefined, 404, 'visit_not_found');
    await row(DOC_B, 'get', url, undefined, 404, 'visit_not_found');
    await row(U.baB, 'get', url, undefined, 404, 'visit_not_found');
    await row(U.recA, 'get', url, undefined, 403, 'forbidden');
  });

  it('POST /labs/orders: DOC (own in_progress visit) ONLY -> 201; SA/BA(A/B)/REC -> 403; foreign DOC -> 403 visit_foreign', async () => {
    const oa = await call(DOC_A1, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID });
    expect(oa.status).toBe(201);
    orderA = oa.body.data.id;
    const ob = await call(DOC_B, 'post', '/api/v1/labs/orders', { visitId: branchBVisitId, labTestId: CATALOG_ID });
    expect(ob.status).toBe(201);
    orderB = ob.body.data.id;
    await row(U.sa, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID }, 403, 'forbidden');
    await row(U.baA, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID }, 403, 'forbidden');
    await row(U.baB, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID }, 403, 'forbidden');
    await row(U.recA, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID }, 403, 'forbidden');
    await row(DOC_A2, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID }, 403, 'visit_foreign');
    await row(DOC_B, 'post', '/api/v1/labs/orders', { visitId: openVisitId, labTestId: CATALOG_ID }, 403, 'visit_foreign');
  });

  it('GET /labs/queue?status=ordered: SA/DOC all branches; BA/REC branch-filtered', async () => {
    const ids = async (who: string) => (await call(who, 'get', '/api/v1/labs/queue?status=ordered', undefined));
    const sa = await ids(U.sa);
    expect(sa.status).toBe(200);
    const saIds = sa.body.data.map((o: { id: string }) => o.id);
    expect(saIds).toContain(orderA);
    expect(saIds).toContain(orderB);

    const doc = await ids(DOC_A1);
    expect(doc.status).toBe(200);
    expect(doc.body.data.map((o: { id: string }) => o.id)).toContain(orderB); // DOC sees all

    const baA = await ids(U.baA);
    expect(baA.status).toBe(200);
    const baAIds = baA.body.data.map((o: { id: string }) => o.id);
    expect(baAIds).toContain(orderA);
    expect(baAIds).not.toContain(orderB);

    const baB = await ids(U.baB);
    expect(baB.status).toBe(200);
    const baBIds = baB.body.data.map((o: { id: string }) => o.id);
    expect(baBIds).toContain(orderB);
    expect(baBIds).not.toContain(orderA);

    const rec = await ids(U.recA);
    expect(rec.status).toBe(200);
    const recIds = rec.body.data.map((o: { id: string }) => o.id);
    expect(recIds).toContain(orderA);
    expect(recIds).not.toContain(orderB);
  });

  it('GET /lab-tests?search=: SA/BA(A/B)/DOC(A/B) -> 200 (catalog visible); REC -> 403', async () => {
    for (const who of [U.sa, U.baA, U.baB, DOC_A1, DOC_A2, DOC_B]) {
      const res = await call(who, 'get', `/api/v1/lab-tests?search=rs-sweep`, undefined);
      expect(res.status, who).toBe(200);
      expect(res.body.data.some((t: { id: string }) => t.id === CATALOG_ID), who).toBe(true);
    }
    await row(U.recA, 'get', '/api/v1/lab-tests?search=rs-sweep', undefined, 403, 'forbidden');
  });

  it('POST /lab-tests: SA/BA(A/B) -> 200; DOC(A/B)/REC -> 403', async () => {
    const base = { nameAr: 'سويت جديد', price: 50, resultType: 'NUMERIC' };
    await row(U.sa, 'post', '/api/v1/lab-tests', { ...base, nameEn: 'rs-sweep-new-sa' }, 200);
    await row(U.baA, 'post', '/api/v1/lab-tests', { ...base, nameEn: 'rs-sweep-new-baa' }, 200);
    await row(U.baB, 'post', '/api/v1/lab-tests', { ...base, nameEn: 'rs-sweep-new-bab' }, 200);
    for (const who of [DOC_A1, DOC_A2, DOC_B, U.recA]) {
      await row(who, 'post', '/api/v1/lab-tests', { ...base, nameEn: `rs-sweep-deny-${who.slice(-2)}` }, 403, 'forbidden');
    }
  });

  it('PATCH /lab-tests/{id}: SA/BA(A/B) -> 200; DOC(A/B)/REC -> 403', async () => {
    const url = `/api/v1/lab-tests/${CATALOG_ID}`;
    const body = { unit: 'sweep-u' };
    await row(U.sa, 'patch', url, body, 200);
    await row(U.baA, 'patch', url, body, 200);
    await row(U.baB, 'patch', url, body, 200);
    for (const who of [DOC_A1, DOC_A2, DOC_B, U.recA]) {
      await row(who, 'patch', url, body, 403, 'forbidden');
    }
  });

  it('POST /labs/orders/{id}/result: SA -> 201 (first); BA-A/REC-A/DOC -> 409 (already entered); BA-B -> 404 (branch-invisible)', async () => {
    const url = `/api/v1/labs/orders/${orderA}/result`;
    const body = { valueNumeric: 5.5 };
    await row(U.sa, 'post', url, body, 201);
    await row(U.baA, 'post', url, body, 409, 'lab_result_exists');
    await row(U.recA, 'post', url, body, 409, 'lab_result_exists');
    // DOC sees ALL branches in the result lookup (Task 8 ruling) -> 409, not 404.
    await row(DOC_A1, 'post', url, body, 409, 'lab_result_exists');
    await row(DOC_B, 'post', url, body, 409, 'lab_result_exists');
    await row(U.baB, 'post', url, body, 404, 'lab_order_not_found');
  });

  it('GET /labs/queue?status=result_ready: orderA visible to SA/BA-A/REC-A/DOC; hidden from BA-B', async () => {
    const check = async (who: string, mustContain: boolean) => {
      const res = await call(who, 'get', '/api/v1/labs/queue?status=result_ready', undefined);
      expect(res.status, who).toBe(200);
      const has = res.body.data.some((o: { id: string }) => o.id === orderA);
      expect(has, who).toBe(mustContain);
    };
    await check(U.sa, true);
    await check(U.baA, true);
    await check(U.recA, true);
    await check(DOC_A1, true);
    await check(U.baB, false);
  });

  it('POST /visits/{id}/complete: DENIED first on in_progress — BA(A/B)/REC -> 403, foreign DOC -> 403 visit_foreign; then DOC-own -> 200, SA -> 409', async () => {
    const url = `/api/v1/visits/${finalVisitId}/complete`;
    await row(U.baA, 'post', url, {}, 403, 'forbidden');
    await row(U.baB, 'post', url, {}, 403, 'forbidden');
    await row(U.recA, 'post', url, {}, 403, 'forbidden');
    await row(DOC_A2, 'post', url, {}, 403, 'visit_foreign');
    await row(DOC_B, 'post', url, {}, 403, 'visit_foreign');
    await row(DOC_A1, 'post', url, {}, 200);
    await row(U.sa, 'post', url, {}, 409, 'visit_completed');
  });

  it('POST /visits/{id}/corrections on IN_PROGRESS: DOC-own/SA/foreign DOC -> 409 visit_in_progress (status before role); BA/REC -> 403', async () => {
    const url = `/api/v1/visits/${openVisitId}/corrections`;
    const body = { body: 'sweep correction (early)' };
    await row(DOC_A1, 'post', url, body, 409, 'visit_in_progress');
    await row(U.sa, 'post', url, body, 409, 'visit_in_progress');
    await row(DOC_A2, 'post', url, body, 409, 'visit_in_progress');
    await row(DOC_B, 'post', url, body, 409, 'visit_in_progress');
    await row(U.baA, 'post', url, body, 403, 'forbidden');
    await row(U.baB, 'post', url, body, 403, 'forbidden');
    await row(U.recA, 'post', url, body, 403, 'forbidden');
  });

  it('POST /visits/{id}/corrections on COMPLETED: DOC-own/SA -> 201; foreign DOC(A/B) -> 403 visit_foreign; BA(A/B)/REC -> 403', async () => {
    const url = `/api/v1/visits/${finalVisitId}/corrections`;
    const body = { body: 'sweep correction (late)' };
    await row(DOC_A1, 'post', url, body, 201);
    await row(U.sa, 'post', url, body, 201);
    await row(DOC_A2, 'post', url, body, 403, 'visit_foreign');
    await row(DOC_B, 'post', url, body, 403, 'visit_foreign');
    await row(U.baA, 'post', url, body, 403, 'forbidden');
    await row(U.baB, 'post', url, body, 403, 'forbidden');
    await row(U.recA, 'post', url, body, 403, 'forbidden');
  });

  it('GET /patients/{id}/timeline: SA/BA-A/DOC(any, cross-branch BY DESIGN) -> 200; BA-B -> 404 patient_not_found; REC -> 403', async () => {
    const url = `/api/v1/patients/${PATIENT_ID}/timeline`;
    await row(U.sa, 'get', url, undefined, 200);
    await row(U.baA, 'get', url, undefined, 200); // creator branch A
    await row(DOC_A1, 'get', url, undefined, 200);
    await row(DOC_A2, 'get', url, undefined, 200);
    await row(DOC_B, 'get', url, undefined, 200); // cross-branch doctor read is by design (docs/02)
    // Patient only reachable via branch A (creator branch, no branch-B appointment).
    await row(U.baB, 'get', url, undefined, 404, 'patient_not_found');
    await row(U.recA, 'get', url, undefined, 403, 'forbidden');
  });
});

/**
 * RBAC + branch sweep over every Phase-3 endpoint (Task 17; role matrix in
 * docs/02-roles-permissions.md + design rulings R1–R14). Every row asserts the
 * status the Phase-3 feature tests already pin (invoices.test.ts,
 * payments.test.ts, reports.test.ts, chat.test.ts, chat-files.test.ts) —
 * expectation class: allowed -> 2xx/400/404/409/503 (never 403); denied ->
 * 403 or 404. Portal-type mismatch is 401, not 403 (ADR-0005).
 *
 * Branch/role rulings, per endpoint:
 * - Invoices: BA-B/REC-B against a branch-a invoice READ/PATCH/PAYMENT -> 404
 *   invoice_not_found (no existence leak). DOC reads ONLY own-visit invoices:
 *   own -> 200, foreign or visit-less -> 404 invoice_not_found (ownership
 *   check before branch scope, pinned by invoices.test.ts). DOC may not
 *   create/patch/pay -> 403 at the @Roles guard. Creating for a patient
 *   outside the caller's branches -> 403 branch_forbidden (patient is global;
 *   the creator branch scopes the invoice).
 * - void/refund: SA/BA only. REC/DOC -> 403 (role guard, fires before the
 *   invoice lookup); BA-B -> 404 invoice_not_found (scoped load, 404 chain).
 * - Reports: SA/BA only (R10). BA with ?branch= outside scope -> 403
 *   branch_forbidden (service); REC/DOC -> 403 forbidden (route guard).
 * - Chat: doctors have NO chat access (docs/02) — 403 forbidden on the four
 *   ChatTokenGuard/RolesGuard routes. /chat/me is a patient-portal route:
 *   any staff token is a portal-type mismatch -> 401 unauthorized (ADR-0005,
 *   same class as a patient token on a staff route). Patient self-scope ->
 *   404 thread_not_found (never 403, no existence leak).
 * - POST /chat/files in the test env (STORAGE_DRIVER=none): allowed roles hit
 *   the defined 503 storage_unavailable AFTER passing the guard — pinning the
 *   guard vs storage ordering (DOC still gets 403 first).
 */
describe('RBAC + branch sweep: Phase 3 endpoints (billing, reports, chat)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  const patientTokens: Record<string, string> = {};
  let phoneSeq = 990_000;

  const P3_PASSWORD = 'RbacP3-Test-Password-1!';
  // Fixed OTP code so the fixture can mint patient tokens via the real OTP
  // flow (same pattern as chat.test.ts).
  const hadDevOtp = 'DEV_OTP' in process.env;
  const BR_A = 'p3-br-a';
  const BR_B = 'p3-br-b';
  const U = {
    sa: 'p3-user-sa',
    baA: 'p3-user-ba-a',
    baB: 'p3-user-ba-b',
    recA: 'p3-user-rec-a',
    recB: 'p3-user-rec-b',
    docA1: 'p3-user-doc-a1',
    docA2: 'p3-user-doc-a2',
    docB: 'p3-user-doc-b',
  };
  const DOCROW = 'p3-docrow-a1';
  const PAT = 'p3-pat-1';
  const CP1 = { user: 'p3-cp-usr-1', id: 'p3-cp-1', phone: '+20109631102', nameAr: 'مريض ف3 أ' };
  const CP2 = { user: 'p3-cp-usr-2', id: 'p3-cp-2', phone: '+20109631103', nameAr: 'مريض ف3 ب' };

  let invVisit = ''; // branch A, attached to DOC_A1's own walk-in visit (OPEN)
  let invManual = ''; // branch A, no visit (OPEN) — PATCH/PAYMENT rows
  let invVoid = ''; // branch A, no visit (OPEN) — void rows
  let invRefund = ''; // branch A, no visit (PAID 100) — refund rows
  let thread1 = ''; // CP1's thread (branch A)
  const RANGE = { from: '2026-01-01', to: '2026-01-31' };
  const REPORTS = ['/reports/revenue', '/reports/by-doctor', '/reports/unpaid', '/reports/lab'] as const;

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2018${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(P3_PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: P3_PASSWORD });
    expect(res.status).toBe(201);
    tokens[id] = res.body.accessToken;
  };

  type Method = 'get' | 'post' | 'patch' | 'delete';
  const call = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const token = patientTokens[who] ?? tokens[who];
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${token}`);
    return body === undefined ? r : r.send(body);
  };
  // Multipart upload (RFC 7578 filename required — see chat-files.test.ts).
  const upload = (who: string, buffer: Buffer, contentType: string) =>
    Request(app.getHttpServer())
      .post('/api/v1/chat/files')
      .set('Authorization', `Bearer ${patientTokens[who] ?? tokens[who]}`)
      .attach('file', buffer, { filename: 'upload.pdf', contentType });
  const row = async (
    who: string,
    method: Method,
    url: string,
    body: Record<string, unknown> | undefined,
    status: number,
    code?: string
  ) => {
    const res = await call(who, method, url, body);
    expect(res.status, `${who} -> ${method.toUpperCase()} ${url}`).toBe(status);
    if (code) expect(res.body.error.code, `${who} code -> ${method.toUpperCase()} ${url}`).toBe(code);
  };

  const newInvoice = async (who: string, visitId?: string): Promise<string> => {
    const res = await call(who, 'post', '/api/v1/invoices', {
      patientId: PAT,
      ...(visitId ? { visitId } : {}),
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };

  beforeAll(async () => {
    if (!hadDevOtp) process.env.DEV_OTP = '123456';
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    // Tax 0 branch for clean totals (100.00 per single item).
    await prisma.branch.create({ data: { id: BR_A, name: 'Sweep3 A', taxRate: '0.00' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'Sweep3 B', taxRate: '0.00' } });

    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.baB, StaffRole.BRANCH_ADMIN, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await staff(U.recB, StaffRole.RECEPTIONIST, BR_B);
    await staff(U.docA1, StaffRole.DOCTOR, BR_A);
    await staff(U.docA2, StaffRole.DOCTOR, BR_A);
    await staff(U.docB, StaffRole.DOCTOR, BR_B);
    await prisma.doctor.create({ data: { id: DOCROW, userId: U.docA1, slotMinutes: 15 } });
    await prisma.doctorBranch.create({
      data: { doctorId: DOCROW, branchId: BR_A, consultationFee: '200.00' },
    });

    // Global patient, creator branch A (invoices are scoped through it).
    await prisma.patient.create({
      data: { id: PAT, fullNameAr: 'فازة 3', mobile: '+20109631101', createdByBranchId: BR_A },
    });

    const mkPatient = async (p: typeof CP1, branchId: string) => {
      await prisma.user.create({
        data: { id: p.user, fullName: p.nameAr, phone: p.phone, isPatientAccount: true },
      });
      await prisma.patient.create({
        data: { id: p.id, userId: p.user, fullNameAr: p.nameAr, mobile: p.phone, createdByBranchId: branchId },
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
    await mkPatient(CP1, BR_A);
    await mkPatient(CP2, BR_B);

    // DOC_A1's own walk-in visit (branch A) + an invoice attached to it.
    const v = await call(U.recA, 'post', '/api/v1/visits', {
      patientId: PAT,
      doctorId: U.docA1,
      branchId: BR_A,
    });
    expect(v.status).toBe(201);
    invVisit = await newInvoice(U.recA, v.body.data.id as string);
    invManual = await newInvoice(U.recA);
    invVoid = await newInvoice(U.recA);
    invRefund = await newInvoice(U.recA);
    const paid = await call(U.recA, 'post', `/api/v1/invoices/${invRefund}/payments`, {
      amount: 100,
      method: 'CASH',
    });
    expect(paid.status).toBe(201);

    // CP1's lazily-created thread (branch A per R11).
    const me = await call(CP1.user, 'get', '/api/v1/chat/me');
    expect(me.status).toBe(200);
    thread1 = me.body.data.threadId as string;
  });

  afterAll(async () => {
    if (!hadDevOtp) delete process.env.DEV_OTP;
    await app.close();
  });

  it('GET /invoices: SA/BA(A/B)/REC(A/B)/DOC -> 200 (list is role-scoped in the service)', async () => {
    for (const who of [U.sa, U.baA, U.baB, U.recA, U.recB, U.docA1]) {
      const res = await call(who, 'get', '/api/v1/invoices');
      expect(res.status, who).toBe(200);
    }
  });

  it('POST /invoices: SA/BA-A/REC-A -> 201; BA-B/REC-B on a br-a patient -> 403 branch_forbidden; DOC -> 403', async () => {
    await row(U.sa, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    }, 201);
    await row(U.baA, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    }, 201);
    await row(U.recA, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    }, 201);
    await row(U.baB, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    }, 403, 'branch_forbidden');
    await row(U.recB, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    }, 403, 'branch_forbidden');
    await row(U.docA1, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    }, 403, 'forbidden');
  });

  it('GET /invoices/{id} (own-visit invoice): SA/BA-A/REC-A/DOC-own -> 200; BA-B/REC-B/foreign DOCs -> 404 invoice_not_found', async () => {
    const url = `/api/v1/invoices/${invVisit}`;
    await row(U.sa, 'get', url, undefined, 200);
    await row(U.baA, 'get', url, undefined, 200);
    await row(U.recA, 'get', url, undefined, 200);
    await row(U.docA1, 'get', url, undefined, 200);
    // Ownership check first, then branch scope — both 404, no existence leak.
    await row(U.docA2, 'get', url, undefined, 404, 'invoice_not_found');
    await row(U.docB, 'get', url, undefined, 404, 'invoice_not_found');
    await row(U.baB, 'get', url, undefined, 404, 'invoice_not_found');
    await row(U.recB, 'get', url, undefined, 404, 'invoice_not_found');
  });

  it('PATCH /invoices/{id}: SA/BA-A/REC-A -> 200 (OPEN); BA-B/REC-B -> 404 invoice_not_found; DOC -> 403', async () => {
    const url = `/api/v1/invoices/${invManual}`;
    await row(U.sa, 'patch', url, { discount: 0 }, 200);
    await row(U.baA, 'patch', url, { discount: 0 }, 200);
    await row(U.recA, 'patch', url, { discount: 0 }, 200);
    await row(U.baB, 'patch', url, { discount: 0 }, 404, 'invoice_not_found');
    await row(U.recB, 'patch', url, { discount: 0 }, 404, 'invoice_not_found');
    await row(U.docA1, 'patch', url, { discount: 0 }, 403, 'forbidden');
  });

  it('POST /invoices/{id}/payments: SA/BA-A/REC-A -> 201; BA-B/REC-B -> 404 invoice_not_found; DOC -> 403', async () => {
    const url = `/api/v1/invoices/${invManual}/payments`;
    const body = { amount: 1, method: 'CASH' };
    await row(U.sa, 'post', url, body, 201);
    await row(U.baA, 'post', url, body, 201);
    await row(U.recA, 'post', url, body, 201);
    await row(U.baB, 'post', url, body, 404, 'invoice_not_found');
    await row(U.recB, 'post', url, body, 404, 'invoice_not_found');
    await row(U.docA1, 'post', url, body, 403, 'forbidden');
  });

  it('POST /invoices/{id}/void: REC/DOC -> 403, BA-B -> 404 invoice_not_found; BA-A -> 200; 2nd void (SA) -> 409 invoice_void', async () => {
    const url = `/api/v1/invoices/${invVoid}/void`;
    const body = { reason: 'سويت إفالنك' };
    await row(U.recA, 'post', url, body, 403, 'forbidden');
    await row(U.docA1, 'post', url, body, 403, 'forbidden');
    await row(U.baB, 'post', url, body, 404, 'invoice_not_found');
    await row(U.baA, 'post', url, body, 200);
    await row(U.sa, 'post', url, body, 409, 'invoice_void');
  });

  it('POST /invoices/{id}/refund: REC/DOC -> 403, BA-B -> 404 invoice_not_found; BA-A/SA -> 201', async () => {
    const url = `/api/v1/invoices/${invRefund}/refund`;
    await row(U.recA, 'post', url, { amount: 1 }, 403, 'forbidden');
    await row(U.docA1, 'post', url, { amount: 1 }, 403, 'forbidden');
    await row(U.baB, 'post', url, { amount: 1 }, 404, 'invoice_not_found');
    await row(U.baA, 'post', url, { amount: 10 }, 201);
    await row(U.sa, 'post', url, { amount: 90 }, 201);
  });

  it('GET /reports/{revenue|by-doctor|unpaid|lab}: SA/BA(A/B) -> 200; REC/DOC -> 403 forbidden (R10)', async () => {
    for (const path of REPORTS) {
      const url = `/api/v1${path}?from=${RANGE.from}&to=${RANGE.to}`;
      await row(U.sa, 'get', url, undefined, 200);
      await row(U.baA, 'get', url, undefined, 200);
      await row(U.baB, 'get', url, undefined, 200);
      await row(U.recA, 'get', url, undefined, 403, 'forbidden');
      await row(U.docA1, 'get', url, undefined, 403, 'forbidden');
    }
  });

  it('GET /reports/*: BA-B ?branch=<branch-a> -> 403 branch_forbidden (all four)', async () => {
    for (const path of REPORTS) {
      const url = `/api/v1${path}?from=${RANGE.from}&to=${RANGE.to}&branch=${BR_A}`;
      await row(U.baB, 'get', url, undefined, 403, 'branch_forbidden');
    }
  });

  it('GET /reports/*?format=csv: SA -> 200 text/csv (all four)', async () => {
    for (const path of REPORTS) {
      const url = `/api/v1${path}?from=${RANGE.from}&to=${RANGE.to}&format=csv`;
      const res = await call(U.sa, 'get', url);
      expect(res.status, path).toBe(200);
      expect(res.headers['content-type'], path).toContain('text/csv');
    }
  });

  it('GET /chat/threads: SA/BA-A/REC-A -> 200 (branch-scoped inbox); DOC -> 403 forbidden', async () => {
    await row(U.sa, 'get', '/api/v1/chat/threads', undefined, 200);
    await row(U.baA, 'get', '/api/v1/chat/threads', undefined, 200);
    await row(U.recA, 'get', '/api/v1/chat/threads', undefined, 200);
    await row(U.docA1, 'get', '/api/v1/chat/threads', undefined, 403, 'forbidden');
  });

  it('GET /chat/me: patient self -> 200 (own thread); staff token -> 401 (portal-type mismatch, ADR-0005)', async () => {
    await row(CP1.user, 'get', '/api/v1/chat/me', undefined, 200);
    // /chat/me is a patient-portal route: ANY staff token (incl. a doctor's)
    // is rejected by portal type before any role check -> 401, not 403.
    await row(U.docA1, 'get', '/api/v1/chat/me', undefined, 401, 'unauthorized');
  });

  it('GET /chat/threads/{id}/messages: SA/BA-A/REC-A/patient-own -> 200; DOC -> 403; patient-foreign -> 404 thread_not_found', async () => {
    const url = `/api/v1/chat/threads/${thread1}/messages`;
    await row(U.sa, 'get', url, undefined, 200);
    await row(U.baA, 'get', url, undefined, 200);
    await row(U.recA, 'get', url, undefined, 200);
    await row(U.docA1, 'get', url, undefined, 403, 'forbidden');
    await row(CP1.user, 'get', url, undefined, 200);
    await row(CP2.user, 'get', url, undefined, 404, 'thread_not_found');
  });

  it('POST /chat/threads/{id}/messages: SA/BA-A/REC-A/patient-own -> 201; DOC -> 403; patient-foreign -> 404 thread_not_found', async () => {
    const url = `/api/v1/chat/threads/${thread1}/messages`;
    const body = (tag: string) => ({ body: `sweep3 ${tag}` });
    await row(U.docA1, 'post', url, body('doc'), 403, 'forbidden');
    await row(CP2.user, 'post', url, body('cp2'), 404, 'thread_not_found');
    await row(U.baA, 'post', url, body('baa'), 201);
    await row(U.recA, 'post', url, body('reca'), 201);
    await row(U.sa, 'post', url, body('sa'), 201);
    await row(CP1.user, 'post', url, body('cp1'), 201);
  });

  it('POST /chat/files: DOC -> 403 (guard first, no file needed); REC-A/patient -> 503 storage_unavailable (test env, STORAGE_DRIVER=none)', async () => {
    // The guard runs before the file interceptor: no body reaches multer.
    await row(U.docA1, 'post', '/api/v1/chat/files', {}, 403, 'forbidden');
    const pdf = Buffer.from('%PDF-1.4 sweep3');
    const rec = await upload(U.recA, pdf, 'application/pdf');
    expect(rec.status).toBe(503);
    expect(rec.body.error.code).toBe('storage_unavailable');
    const pat = await upload(CP1.user, pdf, 'application/pdf');
    expect(pat.status).toBe(503);
    expect(pat.body.error.code).toBe('storage_unavailable');
  });

  it('patient token on a staff route: GET /invoices -> 401 (portal-type rejection, ADR-0005)', async () => {
    await row(CP1.user, 'get', '/api/v1/invoices', undefined, 401, 'unauthorized');
  });
});
