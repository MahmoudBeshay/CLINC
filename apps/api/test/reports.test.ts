import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { InvoiceItemType, InvoiceStatus, PaymentMethod, StaffRole } from '@prisma/client';
import { addDays, cairoDate, toCairoDayKey } from '../src/slots/cairo-tz';

/**
 * Reports API (Phase 3, Task 7): revenue / by-doctor / unpaid / lab + CSV.
 *
 * Fixtures (all via prisma directly, unique rp-* ids; tax 0 on both branches
 * so money math is trivial):
 * - day D   = 2026-12-01 (Cairo); at(dayOffset, hour) = Cairo-local instant.
 * - INV_A_PAID   (br-a, total 100 = consultation 40 + LAB CBC 30 + LAB RFT 30),
 *   PAID: +100 on D. -> revenue D, lab rows.
 * - INV_A_UNPAID (br-a, total 100), PARTIALLY_PAID: +50 on D-1 (outside the
 *   revenue range so D+1 stays payment-free); createdAt = D+1. -> unpaid.
 * - INV_B        (br-b, total 200), PAID: +200 on D, then manual refund -20
 *   on D+2 (status recomputes to PARTIALLY_PAID). -> revenue D + D+2.
 * - INV_B2       (br-b, total 40), OPEN, no payments, createdAt D-2. ->
 *   unpaid: second br-b row so the branch-scoped SA view can pin
 *   createdAt-desc ordering (aUnpaid is br-a, so no single branch holds
 *   the original two unpaid rows).
 * - INV_A_VOID   (br-a, total 30), VOID: +30 and auto-refund -30 both on D
 *   (nets to zero in revenue). -> excluded from unpaid/lab.
 * - INV_A_VISIT  (br-a, total 100, linked to rp-visit -> rp-docrow), PAID:
 *   +100 on D+3 (outside the revenue range). -> by-doctor.
 */
const PASSWORD = 'Reports-Test-Password-1!';

const BR_A = 'rp-a';
const BR_B = 'rp-b';
const PAT = 'rp-pat';
const DOCROW = 'rp-docrow';
const VISIT = 'rp-visit';
const U = {
  sa: 'rp-user-sa',
  baA: 'rp-user-ba-a',
  baB: 'rp-user-ba-b',
  recA: 'rp-user-rec-a',
  docA: 'rp-user-doc-a',
};
const INV = {
  aPaid: 'rp-inv-a-paid',
  aUnpaid: 'rp-inv-a-unpaid',
  b: 'rp-inv-b',
  b2: 'rp-inv-b2',
  aVoid: 'rp-inv-a-void',
  aVisit: 'rp-inv-a-visit',
};

// Cairo calendar day D = 2026-12-01; key(offset) is the 'YYYY-MM-DD' day key.
const D0 = cairoDate(2026, 12, 1);
const at = (dayOffset: number, hour: number) =>
  new Date(addDays(D0, dayOffset).getTime() + hour * 3_600_000);
const key = (dayOffset: number) => toCairoDayKey(addDays(D0, dayOffset));

describe('Reports API (Phase 3, Task 7)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 981_000;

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

  type Method = 'get' | 'post' | 'patch';
  const as = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${tokens[who]}`);
    return body === undefined ? r : r.send(body);
  };

  const getReport = (who: string, path: string, qs: Record<string, string>) => {
    const query = new URLSearchParams(qs).toString();
    return as(who, 'get', `/api/v1${path}?${query}`);
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    await prisma.branch.create({ data: { id: BR_A, name: 'Rep A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'Rep B' } });

    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.baB, StaffRole.BRANCH_ADMIN, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await staff(U.docA, StaffRole.DOCTOR, BR_A);

    await prisma.patient.create({
      data: { id: PAT, fullNameAr: 'تقرير', mobile: '+20109700201', createdByBranchId: BR_A },
    });
    await prisma.doctor.create({ data: { id: DOCROW, userId: U.docA, slotMinutes: 15 } });
    await prisma.doctorBranch.create({
      data: { doctorId: DOCROW, branchId: BR_A, consultationFee: '100.00' },
    });
    await prisma.visit.create({
      data: {
        id: VISIT,
        branchId: BR_A,
        patientId: PAT,
        doctorId: DOCROW,
        status: 'COMPLETED',
        startedAt: at(3, 8),
        completedAt: at(3, 9),
      },
    });

    const money = {
      currency: 'EGP',
      taxRate: '0.00',
      subtotal: '100.00',
      discount: '0.00',
    } as const;

    // 1) br-a manual invoice, fully paid on D (total 100; two 30-EGP LAB lines).
    await prisma.invoice.create({
      data: {
        id: INV.aPaid,
        branchId: BR_A,
        patientId: PAT,
        status: InvoiceStatus.PAID,
        total: '100.00',
        ...money,
        issuedAt: at(0, 10),
        createdAt: at(0, 9),
      },
    });
    await prisma.invoiceItem.createMany({
      data: [
        { invoiceId: INV.aPaid, description: 'استشارة', qty: 1, unitPrice: '40.00', itemType: InvoiceItemType.CONSULTATION },
        { invoiceId: INV.aPaid, description: 'CBC', qty: 1, unitPrice: '30.00', itemType: InvoiceItemType.LAB },
        { invoiceId: INV.aPaid, description: 'RFT', qty: 1, unitPrice: '30.00', itemType: InvoiceItemType.LAB },
      ],
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.aPaid,
        amount: '100.00',
        method: PaymentMethod.CASH,
        recordedBy: U.sa,
        createdAt: at(0, 10),
      },
    });

    // 2) br-a partial-paid 50/100; createdAt = D+1, payment on D-1 (kept OUT
    // of the revenue range so D+1 has no payment rows).
    await prisma.invoice.create({
      data: {
        id: INV.aUnpaid,
        branchId: BR_A,
        patientId: PAT,
        status: InvoiceStatus.PARTIALLY_PAID,
        total: '100.00',
        ...money,
        issuedAt: at(-1, 10),
        createdAt: at(1, 9),
      },
    });
    await prisma.invoiceItem.createMany({
      data: [
        { invoiceId: INV.aUnpaid, description: 'استشارة', qty: 1, unitPrice: '100.00', itemType: InvoiceItemType.CONSULTATION },
      ],
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.aUnpaid,
        amount: '50.00',
        method: PaymentMethod.CASH,
        recordedBy: U.sa,
        createdAt: at(-1, 10),
      },
    });

    // 3) br-b invoice paid 200 on D, manual refund -20 on D+2
    // (status recomputes to PARTIALLY_PAID, balance 20).
    await prisma.invoice.create({
      data: {
        id: INV.b,
        branchId: BR_B,
        patientId: PAT,
        status: InvoiceStatus.PARTIALLY_PAID,
        subtotal: '200.00',
        total: '200.00',
        currency: 'EGP',
        taxRate: '0.00',
        discount: '0.00',
        issuedAt: at(0, 11),
        createdAt: at(0, 9),
      },
    });
    await prisma.invoiceItem.createMany({
      data: [
        { invoiceId: INV.b, description: 'استشارة', qty: 1, unitPrice: '200.00', itemType: InvoiceItemType.CONSULTATION },
      ],
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.b,
        amount: '200.00',
        method: PaymentMethod.CARD,
        recordedBy: U.sa,
        createdAt: at(0, 11),
      },
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.b,
        amount: '-20.00',
        method: PaymentMethod.OTHER,
        reference: 'manual-refund',
        recordedBy: U.sa,
        createdAt: at(2, 10),
      },
    });

    // 4) br-a voided invoice: +30 and its auto-refund -30 both on D (net zero).
    await prisma.invoice.create({
      data: {
        id: INV.aVoid,
        branchId: BR_A,
        patientId: PAT,
        status: InvoiceStatus.VOID,
        total: '30.00',
        ...money,
        subtotal: '30.00',
        voidReason: 'double entry',
        voidBy: U.sa,
        issuedAt: at(0, 12),
        createdAt: at(0, 9),
      },
    });
    await prisma.invoiceItem.createMany({
      data: [
        { invoiceId: INV.aVoid, description: 'تحليل', qty: 1, unitPrice: '30.00', itemType: InvoiceItemType.OTHER },
      ],
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.aVoid,
        amount: '30.00',
        method: PaymentMethod.CASH,
        recordedBy: U.sa,
        createdAt: at(0, 12),
      },
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.aVoid,
        amount: '-30.00',
        method: PaymentMethod.OTHER,
        reference: 'auto-refund-on-void',
        recordedBy: U.sa,
        createdAt: at(0, 13),
      },
    });

    // 5) br-a visit-linked invoice, paid on D+3 (outside the revenue range).
    await prisma.invoice.create({
      data: {
        id: INV.aVisit,
        branchId: BR_A,
        patientId: PAT,
        visitId: VISIT,
        status: InvoiceStatus.PAID,
        total: '100.00',
        ...money,
        issuedAt: at(3, 10),
        createdAt: at(3, 9),
      },
    });
    await prisma.invoiceItem.createMany({
      data: [
        { invoiceId: INV.aVisit, description: 'استشارة', qty: 1, unitPrice: '100.00', itemType: InvoiceItemType.CONSULTATION },
      ],
    });
    await prisma.payment.create({
      data: {
        invoiceId: INV.aVisit,
        amount: '100.00',
        method: PaymentMethod.CASH,
        recordedBy: U.sa,
        createdAt: at(3, 10),
      },
    });

    // 6) br-b open invoice, no payments (total 40, createdAt D-2). Consultation
    // line only (never LAB) and no payments -> invisible to revenue / by-doctor
    // / lab; exists solely as a second br-b unpaid row (createdAt-desc pin).
    await prisma.invoice.create({
      data: {
        id: INV.b2,
        branchId: BR_B,
        patientId: PAT,
        status: InvoiceStatus.OPEN,
        subtotal: '40.00',
        total: '40.00',
        currency: 'EGP',
        taxRate: '0.00',
        discount: '0.00',
        issuedAt: at(-2, 9),
        createdAt: at(-2, 8),
      },
    });
    await prisma.invoiceItem.createMany({
      data: [
        { invoiceId: INV.b2, description: 'استشارة', qty: 1, unitPrice: '40.00', itemType: InvoiceItemType.CONSULTATION },
      ],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('revenue: groups payments by Cairo day, refunds negative, void nets to zero, branch-scoped', async () => {
    const range = { from: key(0), to: key(2) };

    // SA exact-array assertions are branch-scoped (?branch=) so payments from
    // other suites in the shared cms_test DB can never enter the pinned views
    // (the fixtures span both branches).
    const saA = await getReport(U.sa, '/reports/revenue', { ...range, branch: BR_A });
    expect(saA.status).toBe(200);
    // br-a D..D+2: D: 100 (aPaid) + 30 - 30 (aVoid nets to zero) = 100.00.
    // No row for D+1 or D+2 (no br-a payments those days).
    expect(saA.body.data).toEqual([{ date: key(0), netEgp: '100.00' }]);

    const saB = await getReport(U.sa, '/reports/revenue', { ...range, branch: BR_B });
    expect(saB.status).toBe(200);
    // br-b D..D+2: D: 200 (b); D+2: -20.00 (manual refund, negative).
    // No row for D+1 (no payments that day).
    expect(saB.body.data).toEqual([
      { date: key(0), netEgp: '200.00' },
      { date: key(2), netEgp: '-20.00' },
    ]);

    // BA-A: same range restricted to br-a -> only the 100 payment on D.
    const baA = await getReport(U.baA, '/reports/revenue', range);
    expect(baA.status).toBe(200);
    expect(baA.body.data).toEqual([{ date: key(0), netEgp: '100.00' }]);

    // BA-B asking for br-a (outside their scope) -> 403 branch_forbidden.
    const baBOther = await getReport(U.baB, '/reports/revenue', { ...range, branch: BR_A });
    expect(baBOther.status).toBe(403);
    expect(baBOther.body.error.code).toBe('branch_forbidden');

    // REC / DOC -> 403 forbidden.
    const rec = await getReport(U.recA, '/reports/revenue', range);
    expect(rec.status).toBe(403);
    expect(rec.body.error.code).toBe('forbidden');
    const doc = await getReport(U.docA, '/reports/revenue', range);
    expect(doc.status).toBe(403);
    expect(doc.body.error.code).toBe('forbidden');
  });

  it('by-doctor: only visit-linked payments, grouped by doctor name', async () => {
    // D+3 holds exactly the visit-linked payment (br-a — the only branch with
    // a visit-linked invoice; ?branch= keeps foreign suites' payments out).
    const res = await getReport(U.sa, '/reports/by-doctor', { from: key(3), to: key(3), branch: BR_A });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { doctorId: DOCROW, doctorName: U.docA, netEgp: '100.00' },
    ]);

    // Range D..D+2 has payments but none are visit-linked -> empty.
    const empty = await getReport(U.sa, '/reports/by-doctor', { from: key(0), to: key(2), branch: BR_A });
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);
  });

  it('unpaid: OPEN/PARTIALLY_PAID with balance, createdAt desc; paid & void excluded; optional from/to', async () => {
    // SA exact-count assertions are branch-scoped (?branch=) so other suites'
    // OPEN/PARTIALLY_PAID invoices in the shared cms_test DB can never enter
    // the pinned views (aUnpaid on br-a; b + b2 on br-b).
    const allA = await getReport(U.sa, '/reports/unpaid', { branch: BR_A });
    expect(allA.status).toBe(200);
    expect(allA.body.data).toHaveLength(1);
    expect(allA.body.data[0]).toMatchObject({
      invoiceId: INV.aUnpaid,
      patientNameAr: 'تقرير',
      status: 'PARTIALLY_PAID',
      total: '100.00',
      paid: '50.00',
      balance: '50.00',
    });
    expect(typeof allA.body.data[0].createdAt).toBe('string');
    const ids = allA.body.data.map((r: { invoiceId: string }) => r.invoiceId);
    expect(ids).not.toContain(INV.aPaid); // PAID
    expect(ids).not.toContain(INV.aVoid); // VOID
    expect(ids).not.toContain(INV.aVisit); // PAID

    // createdAt desc: D (b) before D-2 (b2).
    const allB = await getReport(U.sa, '/reports/unpaid', { branch: BR_B });
    expect(allB.status).toBe(200);
    expect(allB.body.data).toHaveLength(2);
    expect(allB.body.data[0]).toMatchObject({
      invoiceId: INV.b,
      status: 'PARTIALLY_PAID',
      total: '200.00',
      paid: '180.00',
      balance: '20.00',
    });
    expect(allB.body.data[1]).toMatchObject({
      invoiceId: INV.b2,
      status: 'OPEN',
      total: '40.00',
      paid: '0.00',
      balance: '40.00',
    });

    // Optional from/to on invoice.createdAt: D+1..D+2 keeps only aUnpaid.
    const filtered = await getReport(U.sa, '/reports/unpaid', { branch: BR_A, from: key(1), to: key(2) });
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toHaveLength(1);
    expect(filtered.body.data[0].invoiceId).toBe(INV.aUnpaid);

    // BA-A sees only their branch's unpaid invoice.
    const baA = await getReport(U.baA, '/reports/unpaid', {});
    expect(baA.status).toBe(200);
    expect(baA.body.data).toHaveLength(1);
    expect(baA.body.data[0].invoiceId).toBe(INV.aUnpaid);
  });

  it('lab: LAB lines of non-void invoices in range (R9 net = qty*unit - item discount)', async () => {
    // br-a holds all LAB lines; ?branch= keeps foreign suites' LAB invoices out.
    const res = await getReport(U.sa, '/reports/lab', { from: key(0), to: key(2), branch: BR_A });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    const byItem = new Map<string, { item: string; issuedAt: string }>(
      res.body.data.map((r: { item: string; issuedAt: string }) => [r.item, r]),
    );
    for (const item of ['CBC', 'RFT']) {
      expect(byItem.get(item)).toMatchObject({
        invoiceId: INV.aPaid,
        patientNameAr: 'تقرير',
        item,
        amount: '30.00',
        invoiceStatus: 'PAID',
      });
    }
    // issuedAt is the invoice's issuedAt (set when first paid).
    expect(new Date(byItem.get('CBC')!.issuedAt).toISOString()).toBe(at(0, 10).toISOString());
    // Void invoice lines and out-of-range invoices are excluded.
    const ids = res.body.data.map((r: { invoiceId: string }) => r.invoiceId);
    expect(ids).not.toContain(INV.aVoid);
    expect(ids).not.toContain(INV.aVisit);

    // BA-B (no lab invoices on br-b) -> empty, not an error.
    const baB = await getReport(U.baB, '/reports/lab', { from: key(0), to: key(2) });
    expect(baB.status).toBe(200);
    expect(baB.body.data).toEqual([]);
  });

  it('csv: format=csv -> text/csv + BOM + header row + rows; unpaid downloads as <report>.csv', async () => {
    // Branch-scoped (br-a) like the JSON revenue assertion: the pinned cell
    // values are recomputed to br-a's net (100.00 on D; void nets to zero).
    // The -20.00 refund value stays pinned by the br-b JSON assertion above.
    const rev = await getReport(U.sa, '/reports/revenue', { from: key(0), to: key(2), branch: BR_A, format: 'csv' });
    expect(rev.status).toBe(200);
    expect(rev.headers['content-type']).toContain('text/csv');
    expect(rev.headers['content-type']).toContain('utf-8');
    expect(rev.headers['content-disposition']).toContain(`filename="revenue-${key(0)}-${key(2)}.csv"`);
    // UTF-8 BOM + header + first row.
    expect(rev.text.startsWith('\uFEFFdate,netEgp\n')).toBe(true);
    expect(rev.text).toContain(`${key(0)},100.00`);

    const unpaid = await getReport(U.sa, '/reports/unpaid', { format: 'csv' });
    expect(unpaid.status).toBe(200);
    expect(unpaid.headers['content-type']).toContain('text/csv');
    // No dates in the unpaid filename.
    expect(unpaid.headers['content-disposition']).toContain('filename="unpaid.csv"');
    expect(unpaid.text.startsWith('\uFEFFinvoiceId,patientNameAr,status,total,paid,balance,createdAt\n')).toBe(true);
    expect(unpaid.text).toContain(INV.aUnpaid);
    expect(unpaid.text).toContain('50.00');

    // Without format=csv the same query is JSON.
    const json = await getReport(U.sa, '/reports/revenue', { from: key(0), to: key(2) });
    expect(json.headers['content-type']).toContain('application/json');
  });

  it('range validation: missing -> 422 report_requires_range; malformed or from>to -> 422 date_range_invalid', async () => {
    const missing = await getReport(U.sa, '/reports/revenue', {});
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe('report_requires_range');

    const half = await getReport(U.sa, '/reports/lab', { from: key(0) });
    expect(half.status).toBe(422);
    expect(half.body.error.code).toBe('report_requires_range');

    const malformed = await getReport(U.sa, '/reports/revenue', { from: 'garbage', to: key(2) });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe('date_range_invalid');

    // Not a real calendar date.
    const impossible = await getReport(U.sa, '/reports/lab', { from: '2026-02-30', to: '2026-03-01' });
    expect(impossible.status).toBe(422);
    expect(impossible.body.error.code).toBe('date_range_invalid');

    const reversed = await getReport(U.sa, '/reports/revenue', { from: key(2), to: key(0) });
    expect(reversed.status).toBe(422);
    expect(reversed.body.error.code).toBe('date_range_invalid');

    // Optional-range endpoint validates the range when given.
    const unpaidReversed = await getReport(U.sa, '/reports/unpaid', { from: key(2), to: key(0) });
    expect(unpaidReversed.status).toBe(422);
    expect(unpaidReversed.body.error.code).toBe('date_range_invalid');
  });
});
