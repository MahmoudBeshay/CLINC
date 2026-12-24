import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Invoice CRUD (Phase 3, Task 5): list / detail / create / update.
 * Money assertions use the Task-4 computeTotals semantics (F1-corrected):
 * subtotal = GROSS, discount = item + invoice discounts combined,
 * total = round((subtotal - discount) * (1 + taxRateBps/10000)).
 * Items: consultation 1x200 + CBC 2x150 (item discount 50), invoice discount
 * 20, branch taxRate snapshot 14% -> subtotal 500.00, discount 70.00,
 * total (500-70)*1.14 = 490.20.
 */
const PASSWORD = 'Invoice-Test-Password-1!';

const BR_A = 'bi-br-a';
const BR_B = 'bi-br-b';
const PAT = 'bi-pat-1';
const DOCROW = 'bi-docrow-a';
const U = {
  sa: 'bi-user-sa',
  baA: 'bi-user-ba-a',
  baB: 'bi-user-ba-b',
  recA: 'bi-user-rec-a',
  docA: 'bi-user-doc-a',
};

const ITEMS = [
  { description: 'استشارة', qty: 1, unitPrice: 200, itemType: 'CONSULTATION' },
  { description: 'CBC', qty: 2, unitPrice: 150, discount: 50, itemType: 'LAB' },
];

describe('Invoice CRUD (Phase 3, Task 5)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 970_000;

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2019${phoneSeq++}`;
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

  type Method = 'get' | 'post' | 'patch';
  const as = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${tokens[who]}`);
    return body === undefined ? r : r.send(body);
  };

  let inv1 = ''; // REC-A manual invoice (no visit), branch A
  let visitInvoiceId = ''; // invoice attached to DOC-A's own walk-in visit
  let walkInVisitId = '';

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    await prisma.branch.create({ data: { id: BR_A, name: 'Bill A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'Bill B' } });
    // R5: the tax snapshot comes from branch.taxRate AT CREATION (14%).
    await prisma.branch.update({ where: { id: BR_A }, data: { taxRate: '14.00' } });

    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.baB, StaffRole.BRANCH_ADMIN, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await staff(U.docA, StaffRole.DOCTOR, BR_A);
    await prisma.doctor.create({ data: { id: DOCROW, userId: U.docA, slotMinutes: 15 } });
    await prisma.doctorBranch.create({
      data: { doctorId: DOCROW, branchId: BR_A, consultationFee: '200.00' },
    });

    // Global patient, creator branch A (used as the "manual" invoice branch).
    await prisma.patient.create({
      data: { id: PAT, fullNameAr: 'بيلينغ', mobile: '+20109600101', createdByBranchId: BR_A },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('create: REC-A manual invoice -> 201 with correct totals (tax snapshot 14%)', async () => {
    const res = await as(U.recA, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: ITEMS,
      discount: 20,
    });
    expect(res.status).toBe(201);
    expect(res.body.data.subtotal).toBe('500.00'); // gross 200 + 2*150
    expect(res.body.data.discount).toBe('70.00'); // 50 item + 20 invoice
    expect(res.body.data.total).toBe('490.20'); // (500-70)*1.14
    expect(res.body.data.taxRate).toBe('14.00');
    expect(res.body.data.status).toBe('OPEN');
    expect(res.body.data.paid).toBe('0.00');
    expect(res.body.data.balance).toBe('490.20');
    expect(res.body.data.patient.mobile).toBe('+20109600101');
    inv1 = res.body.data.id;
    expect(inv1).toBeTruthy();
  });

  it('tax snapshot drift: changing branch.taxRate does not change the invoice', async () => {
    // Live branch rate drops to 0 — the invoice must keep its 14% snapshot.
    // Restore in finally so later tests see 14% even if this assertion fails.
    await prisma.branch.update({ where: { id: BR_A }, data: { taxRate: '0.00' } });
    try {
      const res = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, { items: ITEMS });
      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe('490.20');
      expect(res.body.data.taxRate).toBe('14.00');
    } finally {
      await prisma.branch.update({ where: { id: BR_A }, data: { taxRate: '14.00' } });
    }
  });

  it('create: BA-B on br-a patient -> 403 branch_forbidden; REC list is branch-filtered', async () => {
    const denied = await as(U.baB, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'X', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('branch_forbidden');

    // DOC is not an invoice-creating role: 403 from the @Roles guard.
    const docDenied = await as(U.docA, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'X', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    });
    expect(docDenied.status).toBe(403);

    const baBList = await as(U.baB, 'get', '/api/v1/invoices');
    expect(baBList.status).toBe(200);
    expect(baBList.body.meta.page).toBe(1);
    expect(baBList.body.data.map((i: { id: string }) => i.id)).not.toContain(inv1);

    const recList = await as(U.recA, 'get', '/api/v1/invoices');
    expect(recList.status).toBe(200);
    expect(recList.body.data.map((i: { id: string }) => i.id)).toContain(inv1);
  });

  it('detail: BA-B -> 404 invoice_not_found (no existence leak); DOC-foreign -> 404; DOC-own-visit -> 200', async () => {
    // Invoice without a visit: invisible to a doctor (own-visit rule only).
    const docForeign = await as(U.docA, 'get', `/api/v1/invoices/${inv1}`);
    expect(docForeign.status).toBe(404);
    expect(docForeign.body.error.code).toBe('invoice_not_found');

    // Walk-in visit for DOC-A, then an invoice attached to it.
    const v = await as(U.recA, 'post', '/api/v1/visits', {
      patientId: PAT,
      doctorId: U.docA,
      branchId: BR_A,
    });
    expect(v.status).toBe(201);
    walkInVisitId = v.body.data.id;

    const created = await as(U.recA, 'post', '/api/v1/invoices', {
      patientId: PAT,
      visitId: walkInVisitId,
      items: [{ description: 'استشارة', qty: 1, unitPrice: 200, itemType: 'CONSULTATION' }],
    });
    expect(created.status).toBe(201);
    expect(created.body.data.total).toBe('228.00'); // 200*1.14, no discount
    visitInvoiceId = created.body.data.id;

    const own = await as(U.docA, 'get', `/api/v1/invoices/${visitInvoiceId}`);
    expect(own.status).toBe(200);
    expect(own.body.data.visitId).toBe(walkInVisitId);

    const crossBranch = await as(U.baB, 'get', `/api/v1/invoices/${visitInvoiceId}`);
    expect(crossBranch.status).toBe(404);
    expect(crossBranch.body.error.code).toBe('invoice_not_found');

    const unknown = await as(U.recA, 'get', '/api/v1/invoices/no-such-invoice');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('invoice_not_found');
  });

  it('update: OPEN -> 200 recomputes totals; non-OPEN -> 409 invoice_not_open; unknown id -> 404', async () => {
    // Drop the invoice-level discount (items keep their 50 item discount).
    const r1 = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, { discount: 0 });
    expect(r1.status).toBe(200);
    expect(r1.body.data.subtotal).toBe('500.00');
    expect(r1.body.data.discount).toBe('50.00');
    expect(r1.body.data.total).toBe('513.00'); // (500-50)*1.14

    // Full item replacement.
    const r2 = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, {
      items: [{ description: 'X-ray', qty: 1, unitPrice: 100, itemType: 'OTHER' }],
    });
    expect(r2.status).toBe(200);
    expect(r2.body.data.subtotal).toBe('100.00');
    expect(r2.body.data.discount).toBe('0.00');
    expect(r2.body.data.total).toBe('114.00'); // (100-0)*1.14
    expect(r2.body.data.items).toHaveLength(1);
    expect(r2.body.data.items[0].description).toBe('X-ray');

    // DOC may not update invoices (route table: PATCH is SA/BA/REC only).
    const docPatch = await as(U.docA, 'patch', `/api/v1/invoices/${inv1}`, { discount: 0 });
    expect(docPatch.status).toBe(403);

    // >2-decimal money in a patch item -> 400 validation_failed (not 500).
    const badPrice = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, {
      items: [{ description: 'X', qty: 1, unitPrice: 10.123, itemType: 'OTHER' }],
    });
    expect(badPrice.status).toBe(400);
    expect(badPrice.body.error.code).toBe('validation_failed');
    expect(badPrice.body.error.message).toMatch(/amount_not_2dp/);

    const badDiscount = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, {
      items: [{ description: 'X', qty: 1, unitPrice: 100, discount: 0.123, itemType: 'OTHER' }],
    });
    expect(badDiscount.status).toBe(400);
    expect(badDiscount.body.error.code).toBe('validation_failed');
    expect(badDiscount.body.error.message).toMatch(/amount_not_2dp/);

    const unknown = await as(U.recA, 'patch', '/api/v1/invoices/no-such-invoice', { discount: 0 });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('invoice_not_found');

    const empty = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, {});
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe('validation_failed');

    // OPEN-only rule (full PAID lifecycle lands in a later task): force PAID.
    await prisma.invoice.update({ where: { id: inv1 }, data: { status: 'PAID' } });
    const locked = await as(U.recA, 'patch', `/api/v1/invoices/${inv1}`, { discount: 0 });
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe('invoice_not_open');
  });

  it('audit: invoice.created + invoice.updated rows exist with actor REC-A', async () => {
    const created = await prisma.auditLog.findMany({
      where: { entityType: 'invoice', entityId: inv1, action: 'invoice.created' },
    });
    expect(created.length).toBeGreaterThanOrEqual(1);
    for (const row of created) {
      expect(row.actorId).toBe(U.recA);
      expect(row.after).toMatchObject({ id: inv1, total: '490.20', status: 'OPEN' });
    }

    // drift PATCH + two update PATCHes (the 400/409 attempts write no row).
    const updated = await prisma.auditLog.findMany({
      where: { entityType: 'invoice', entityId: inv1, action: 'invoice.updated' },
      orderBy: { createdAt: 'asc' },
    });
    expect(updated.length).toBeGreaterThanOrEqual(2);
    expect(updated.every((r) => r.actorId === U.recA)).toBe(true);
    expect(updated[updated.length - 1].after).toMatchObject({ id: inv1, total: '114.00' });
  });

  it('audit: staff GET /invoices writes invoice.list (entityId null, single-branch scope, no patient identifiers)', async () => {
    const res = await as(U.recA, 'get', '/api/v1/invoices?status=OPEN&page=2');
    expect(res.status).toBe(200);

    const rows = await prisma.auditLog.findMany({
      where: {
        action: 'invoice.list',
        entityType: 'invoice',
        actorId: U.recA,
        after: { path: ['page'], equals: 2 },
      },
    });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.actorRole).toBe(StaffRole.RECEPTIONIST);
    expect(row.entityId).toBeNull();
    // REC-A has exactly one visible branch -> the scoped branch is recorded.
    expect(row.branchId).toBe(BR_A);
    // Filter/page only — an id list would be fine, names never.
    expect(row.after).toEqual({ status: 'OPEN', page: 2 });
    expect(JSON.stringify(row.after)).not.toContain('بيلينغ');
  });

  it('list: per_page is capped at 100 (per_page=999999 behaves as 100; meta.total unaffected)', async () => {
    // The suite has only created a handful of branch-A invoices; add enough
    // rows that the cap is observable in a single page.
    await prisma.invoice.createMany({
      data: Array.from({ length: 105 }, () => ({
        branchId: BR_A,
        patientId: PAT,
        taxRate: '14.00',
        subtotal: '10.00',
        discount: '0.00',
        total: '11.40',
      })),
    });

    const big = await as(U.recA, 'get', '/api/v1/invoices?per_page=999999');
    expect(big.status).toBe(200);
    expect(big.body.data).toHaveLength(100);

    // Identical row set to an explicit per_page=100 (compared as sets: the
    // bulk rows share one createdAt, so tie order within a page is undefined).
    const capped = await as(U.recA, 'get', '/api/v1/invoices?per_page=100');
    expect(capped.status).toBe(200);
    const ids = (r: { body: { data: { id: string }[] } }) =>
      r.body.data.map((i: { id: string }) => i.id).sort();
    expect(ids(capped)).toEqual(ids(big));

    // meta.total counts ALL branch-A invoices regardless of page size.
    const total = await prisma.invoice.count({ where: { branchId: BR_A } });
    expect(big.body.meta.total).toBe(total);
    expect(big.body.meta.total).toBeGreaterThan(100);
  });
});
