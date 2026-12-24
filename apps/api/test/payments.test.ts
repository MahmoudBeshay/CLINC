import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Invoice payments / void / refund + auto-draft (Phase 3, Task 6).
 * Branch tax is 0 for clean math. R4 status rule: netPaid = Σ payments
 * (refunds are negative rows); net <= 0 -> OPEN, 0 < net < total ->
 * PARTIALLY_PAID, net >= total -> PAID. Pinned failure modes:
 * concurrent overpayment (row lock), void-of-paid auto-refund,
 * refund beyond paid (422 refund_exceeds_paid).
 */
const PASSWORD = 'Payment-Test-Password-1!';

const BR_A = 'pay-br-a';
const PAT = 'pay-pat-1';
const DOCROW = 'pay-docrow-a';
const U = {
  sa: 'pay-user-sa',
  baA: 'pay-user-ba-a',
  recA: 'pay-user-rec-a',
  docA: 'pay-user-doc-a',
};
const LAB1 = 'pay-lab-1';
const LAB2 = 'pay-lab-2';

describe('Invoice payments / void / refund (Phase 3, Task 6)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 980_000;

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

  const pay = (
    who: string,
    invoiceId: string,
    amount: number,
    method = 'CASH',
    headers?: Record<string, string>,
  ) =>
    Request(app.getHttpServer())
      .post(`/api/v1/invoices/${invoiceId}/payments`)
      .set('Authorization', `Bearer ${tokens[who]}`)
      .set(headers ?? {})
      .send({ amount, method });

  const detail = async (invoiceId: string) => {
    const res = await as(U.recA, 'get', `/api/v1/invoices/${invoiceId}`);
    expect(res.status).toBe(200);
    return res.body.data as Record<string, unknown>;
  };

  /** Fresh OPEN invoice, single item, total = `total` (branch tax 0). */
  const newInvoice = async (total: number): Promise<string> => {
    const res = await as(U.recA, 'post', '/api/v1/invoices', {
      patientId: PAT,
      items: [{ description: 'خدمة', qty: 1, unitPrice: total, itemType: 'OTHER' }],
    });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    // Tax 0 branch for clean math.
    await prisma.branch.create({ data: { id: BR_A, name: 'Pay A', taxRate: '0.00' } });

    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await staff(U.docA, StaffRole.DOCTOR, BR_A);
    await prisma.doctor.create({ data: { id: DOCROW, userId: U.docA, slotMinutes: 15 } });
    await prisma.doctorBranch.create({
      data: { doctorId: DOCROW, branchId: BR_A, consultationFee: '300.00' },
    });

    await prisma.patient.create({
      data: { id: PAT, fullNameAr: 'مدفوعات', mobile: '+20109600201', createdByBranchId: BR_A },
    });
    await prisma.labTest.create({
      data: { id: LAB1, nameAr: 'تحليل دم', nameEn: 'pay-cbc', price: '120.00', resultType: 'NUMERIC' },
    });
    await prisma.labTest.create({
      data: { id: LAB2, nameAr: 'تحليل سكر', nameEn: 'pay-sugar', price: '80.00', resultType: 'NUMERIC' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('open -> partial -> paid: status transitions + paid/balance strings', async () => {
    const inv = await newInvoice(100);
    let res = await pay(U.recA, inv, 40);
    expect(res.status).toBe(201);
    let d = await detail(inv);
    expect(d.status).toBe('PARTIALLY_PAID');
    expect(d.paid).toBe('40.00');
    expect(d.balance).toBe('60.00');
    expect(d.issuedAt).not.toBeNull();

    res = await pay(U.recA, inv, 60);
    expect(res.status).toBe(201);
    d = await detail(inv);
    expect(d.status).toBe('PAID');
    expect(d.paid).toBe('100.00');
    expect(d.balance).toBe('0.00');

    res = await pay(U.recA, inv, 1);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('invoice_paid');
  });

  it('overpay rejected: balance 100, pay 100.01 -> 422 payment_exceeds_balance (no row)', async () => {
    const inv = await newInvoice(100);
    const res = await pay(U.recA, inv, 100.01);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('payment_exceeds_balance');
    expect(await prisma.payment.count({ where: { invoiceId: inv } })).toBe(0);
  });

  it('concurrent overpayment: two parallel pay 60 on total 100 -> exactly one 201, other 422', async () => {
    const inv = await newInvoice(100);
    const [a, b] = await Promise.all([pay(U.recA, inv, 60), pay(U.recA, inv, 60)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 422]);
    const loser = a.status === 422 ? a : b;
    expect(loser.body.error.code).toBe('payment_exceeds_balance');

    // DB: exactly ONE new payment row, paid '60.00', status PARTIALLY_PAID.
    const rows = await prisma.payment.findMany({ where: { invoiceId: inv } });
    expect(rows).toHaveLength(1);
    const d = await detail(inv);
    expect(d.paid).toBe('60.00');
    expect(d.status).toBe('PARTIALLY_PAID');
  });

  it('idempotency: same key + same amount -> 200 same payment id (no 2nd row); same key different amount -> 409', async () => {
    const inv = await newInvoice(100);
    const r1 = await pay(U.recA, inv, 30, 'CASH', { 'Idempotency-Key': 'pay-key-1' });
    expect(r1.status).toBe(201);
    const id1 = r1.body.data.id;

    const r2 = await pay(U.recA, inv, 30, 'CASH', { 'Idempotency-Key': 'pay-key-1' });
    expect(r2.status).toBe(200);
    expect(r2.body.data.id).toBe(id1);
    expect(await prisma.payment.count({ where: { invoiceId: inv } })).toBe(1);

    const r3 = await pay(U.recA, inv, 40, 'CASH', { 'Idempotency-Key': 'pay-key-1' });
    expect(r3.status).toBe(409);
    expect(r3.body.error.code).toBe('idempotency_conflict');
  });

  it('void: SA with reason -> 200 status VOID + voidReason; 2nd void -> 409 invoice_void; missing reason -> 422; REC -> 403', async () => {
    const inv = await newInvoice(100);

    // REC is not SA/BA.
    let res = await as(U.recA, 'post', `/api/v1/invoices/${inv}/void`, { reason: 'مرفوضة' });
    expect(res.status).toBe(403);

    // Missing reason -> 422 void_requires_reason.
    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/void`, {});
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('void_requires_reason');

    // SA void with reason -> 200 VOID.
    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/void`, { reason: 'مرفوضة' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('VOID');
    expect(res.body.data.voidReason).toBe('مرفوضة');

    // Second void -> 409 invoice_void.
    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/void`, { reason: 'مرة ثانية' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('invoice_void');
  });

  it('void of partially-paid auto-refunds: pay 40/100 then void -> net 0', async () => {
    const inv = await newInvoice(100);
    let res = await pay(U.recA, inv, 40);
    expect(res.status).toBe(201);
    expect((await detail(inv)).status).toBe('PARTIALLY_PAID');

    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/void`, { reason: 'إلغاء' });
    expect(res.status).toBe(200);

    const d = await detail(inv);
    expect(d.status).toBe('VOID');
    expect(d.paid).toBe('0.00');
    const payments = d.payments as Array<Record<string, unknown>>;
    const auto = payments.filter(
      (p) => p.amount === '-40.00' && p.method === 'OTHER' && p.reference === 'auto-refund-on-void',
    );
    expect(auto).toHaveLength(1);
  });

  it('refund: 100 paid -> refund 25 -> PARTIALLY_PAID 75.00; refund 75 -> OPEN 0.00; refund 1 -> 422', async () => {
    const inv = await newInvoice(100);
    const full = await pay(U.recA, inv, 100);
    expect(full.status).toBe(201);
    expect((await detail(inv)).status).toBe('PAID');

    // REC may not refund.
    let res = await as(U.recA, 'post', `/api/v1/invoices/${inv}/refund`, { amount: 1 });
    expect(res.status).toBe(403);

    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/refund`, { amount: 25 });
    expect(res.status).toBe(201);
    let d = await detail(inv);
    expect(d.status).toBe('PARTIALLY_PAID');
    expect(d.paid).toBe('75.00');

    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/refund`, { amount: 75 });
    expect(res.status).toBe(201);
    d = await detail(inv);
    expect(d.status).toBe('OPEN');
    expect(d.paid).toBe('0.00');

    res = await as(U.sa, 'post', `/api/v1/invoices/${inv}/refund`, { amount: 1 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('refund_exceeds_paid');
  });

  it('auto-draft: completing a visit drafts the invoice in the same breath', async () => {
    // Walk-in visit for DOC-A at BR_A + two lab orders.
    const v = await as(U.docA, 'post', '/api/v1/visits', {
      patientId: PAT,
      doctorId: U.docA,
      branchId: BR_A,
    });
    expect(v.status).toBe(201);
    const visitId = v.body.data.id as string;
    const o1 = await as(U.docA, 'post', '/api/v1/labs/orders', { visitId, labTestId: LAB1 });
    expect(o1.status).toBe(201);
    const o2 = await as(U.docA, 'post', '/api/v1/labs/orders', { visitId, labTestId: LAB2 });
    expect(o2.status).toBe(201);

    const c = await as(U.docA, 'post', `/api/v1/visits/${visitId}/complete`);
    expect(c.status).toBe(200);

    // Exactly one invoice references the visit: 3 items, total 300+120+80 = 500.00, OPEN.
    const rows = await prisma.invoice.findMany({ where: { visitId } });
    expect(rows).toHaveLength(1);
    const d = await detail(rows[0].id);
    expect(d.status).toBe('OPEN');
    const items = d.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(3);
    const cons = items.filter((i) => i.itemType === 'CONSULTATION');
    const labs = items.filter((i) => i.itemType === 'LAB');
    expect(cons).toHaveLength(1);
    expect(cons[0].unitPrice).toBe('300.00');
    expect(labs).toHaveLength(2);
    const labPrices = labs.map((i) => i.unitPrice as string).sort();
    expect(labPrices).toEqual(['120.00', '80.00'].sort());
    expect(d.total).toBe('500.00');
    expect(d.paid).toBe('0.00');

    // Second complete -> 409 visit_completed, still exactly one invoice.
    const c2 = await as(U.docA, 'post', `/api/v1/visits/${visitId}/complete`);
    expect(c2.status).toBe(409);
    expect(c2.body.error.code).toBe('visit_completed');
    expect(await prisma.invoice.count({ where: { visitId } })).toBe(1);
  });

  it('audit: payment.recorded / invoice.voided / invoice.refunded rows with correct actor', async () => {
    const inv = await newInvoice(100);
    await pay(U.recA, inv, 10);
    const payRow = await prisma.auditLog.findFirst({
      where: { action: 'payment.recorded', entityId: inv },
    });
    expect(payRow).not.toBeNull();
    expect(payRow!.actorId).toBe(U.recA);
    expect(payRow!.after).toMatchObject({ invoiceId: inv, method: 'CASH' });

    const ref = await as(U.sa, 'post', `/api/v1/invoices/${inv}/refund`, { amount: 4 });
    expect(ref.status).toBe(201);
    const refRow = await prisma.auditLog.findFirst({
      where: { action: 'invoice.refunded', entityId: inv },
    });
    expect(refRow).not.toBeNull();
    expect(refRow!.actorId).toBe(U.sa);

    const inv2 = await newInvoice(50);
    await as(U.sa, 'post', `/api/v1/invoices/${inv2}/void`, { reason: 'اختبار التدقيق' });
    const voidRow = await prisma.auditLog.findFirst({
      where: { action: 'invoice.voided', entityId: inv2 },
    });
    expect(voidRow).not.toBeNull();
    expect(voidRow!.actorId).toBe(U.sa);
    expect(voidRow!.after).toMatchObject({ id: inv2, reason: 'اختبار التدقيق' });
  });
});
