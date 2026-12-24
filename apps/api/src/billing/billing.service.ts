import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InvoiceItemType, InvoiceStatus, PaymentMethod, Prisma, StaffRole, Visit } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { ItemC, TotalsC, centsToDecimal, computeTotals, taxRateToBps, toCents } from './invoice-math';
import {
  CreateInvoiceDto,
  InvoiceDetail,
  InvoiceListItem,
  PatientInvoiceListItem,
  PaymentRow,
  UpdateInvoiceDto,
} from './billing.dto';

/** Stored money is 2-dp (max 12.2 / 10.2 digits) — safe as a double; toCents requires a number. */
function decimalC(d: Prisma.Decimal): number {
  return toCents(d.toNumber());
}

const INVOICE_STATUSES: readonly string[] = [
  InvoiceStatus.OPEN,
  InvoiceStatus.PARTIALLY_PAID,
  InvoiceStatus.PAID,
  InvoiceStatus.VOID,
];

type InvoiceLoaded = Prisma.InvoiceGetPayload<{
  include: {
    patient: { select: { id: true; userId: true; fullNameAr: true; mobile: true } };
    visit: { select: { id: true; doctorId: true } };
    items: true;
    payments: { orderBy: { createdAt: 'asc' } };
  };
}>;

/** Minimal structural shape needed for the list-row mapping. */
interface InvoiceListSource {
  id: string;
  status: InvoiceStatus;
  currency: string;
  subtotal: Prisma.Decimal;
  discount: Prisma.Decimal;
  total: Prisma.Decimal;
  createdAt: Date;
  issuedAt: Date | null;
  payments: { amount: Prisma.Decimal }[];
  patient: { fullNameAr: string; mobile: string };
}

/** Replacement invoice-item row built for the update transaction. */
interface InvoiceItemRow {
  invoiceId: string;
  description: string;
  qty: number;
  unitPrice: string;
  discount: string;
  itemType: InvoiceItemType;
}

/**
 * the line items through Task-4 computeTotals using the invoice's stored
 * taxRate snapshot (R5: never re-read from branch state). Invoices are
 * void-able, never hard-deleted.
 */
@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: BranchScopeService,
    private readonly audit: AuditService,
  ) {}

  /**
   * GET /invoices: SA/BA/REC branch-scoped; DOC sees only invoices attached to
   * their own visits. `{ data, meta: { page, total } }`.
   * Staff access to patient records (list rows carry patient name/phone):
   * audited invoice.list (AGENTS.md D), same rule as invoice.view in detail().
   */
  async list(
    principal: StaffPrincipal,
    q: { status?: string; page: number; perPage: number },
  ): Promise<{ data: InvoiceListItem[]; meta: { page: number; total: number } }> {
    if (q.status !== undefined && !INVOICE_STATUSES.includes(q.status)) {
      throw new BadRequestException({
        error: { code: 'validation_failed', message: `invalid status: ${q.status}` },
      });
    }
    const where: Prisma.InvoiceWhereInput = {
      ...this.scope.branchWhere(principal),
      ...(q.status !== undefined ? { status: q.status as InvoiceStatus } : {}),
    };
    if (principal.role === StaffRole.DOCTOR) {
      const self = await this.prisma.doctor.findUnique({
        where: { userId: principal.userId },
        select: { id: true },
      });
      const visits = self
        ? await this.prisma.visit.findMany({ where: { doctorId: self.id }, select: { id: true } })
        : [];
      where.visitId = { in: visits.map((v) => v.id) };
    }

    const rows = await this.prisma.invoice.findMany({
      where,
      include: {
        patient: { select: { fullNameAr: true, mobile: true } },
        payments: true,
      },
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.perPage,
      take: q.perPage,
    });
    const total = await this.prisma.invoice.count({ where });
    const visible = this.scope.visibleBranchIds(principal);
    await this.audit.append({
      action: 'invoice.list',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'invoice',
      entityId: null,
      // The caller's branch only when the scope is exactly one branch; SA and
      // multi-branch BAs get null. `after` carries the query filter/page only —
      // no patient identifiers.
      branchId: visible !== 'all' && visible.length === 1 ? visible[0] : null,
      after: { status: q.status ?? null, page: q.page },
    });
    return { data: rows.map((r) => this.toListItem(r)), meta: { page: q.page, total } };
  }

  /**
   * GET /invoices/{id}: non-SA outside the invoice's branch -> 404
   * invoice_not_found (no existence leak); DOC only own-visit invoices -> 404.
   * Staff access to a patient record: audited invoice.view (AGENTS.md D).
   */
  async detail(principal: StaffPrincipal, invoiceId: string): Promise<InvoiceDetail> {
    const inv = await this.assertVisible(principal, invoiceId);
    await this.audit.append({
      action: 'invoice.view',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'invoice',
      entityId: inv.id,
      branchId: inv.branchId,
      after: { id: inv.id },
    });
    return this.toDetail(inv);
  }

  /**
   * Patient self-scope read (route lands in Task 11): the caller's own invoices
   * only; anything else is 404 patient_not_found (never 403 — no existence leak).
   */
  async patientDetail(patientUserId: string, invoiceId: string): Promise<InvoiceDetail> {
    const inv = await this.loadInvoice(invoiceId);
    if (!inv || inv.patient.userId !== patientUserId) {
      throw this.notFound('patient_not_found', 'Not found');
    }
    return this.toDetail(inv);
  }

  /**
   * Patient self-scope list (Phase 3, Task 11): the caller's own invoices
   * only, newest first, cap 100. Money reuses the list-row mapping (paid =
   * Σ payments incl. refunds, balance floored at 0); the projection drops the
   * patient-identity fields because the caller IS the patient. Own-data read:
   * no audit row.
   */
  async patientInvoiceList(patientUserId: string): Promise<PatientInvoiceListItem[]> {
    const rows = await this.prisma.invoice.findMany({
      where: { patient: { userId: patientUserId } },
      include: { patient: { select: { fullNameAr: true, mobile: true } }, payments: { select: { amount: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map((r) => {
      const item = this.toListItem(r);
      return {
        id: item.id,
        status: item.status,
        currency: item.currency,
        subtotal: item.subtotal,
        discount: item.discount,
        total: item.total,
        paid: item.paid,
        balance: item.balance,
        createdAt: item.createdAt,
        issuedAt: item.issuedAt,
      };
    });
  }

  /**
   * POST /invoices (SA/BA/REC; DOC is 403 at the guard): branch = the linked
   * visit's branch (visit must exist + belong to the same patient) else the
   * patient's creator branch; null -> 422 invoice_branch_required; out of
   * scope -> 403 branch_forbidden. taxRate is snapshotted from the branch at
   * creation (R5) and stored on the invoice.
   */
  async create(principal: StaffPrincipal, dto: CreateInvoiceDto): Promise<InvoiceDetail> {
    const patient = await this.prisma.patient.findUnique({
      where: { id: dto.patientId },
      select: { id: true, active: true, createdByBranchId: true },
    });
    if (!patient) throw this.notFound('patient_not_found', 'Patient not found');
    if (!patient.active) {
      throw new UnprocessableEntityException({
        error: { code: 'patient_inactive', message: 'Patient is deactivated' },
      });
    }

    let branchId: string | null;
    if (dto.visitId) {
      const visit = await this.prisma.visit.findUnique({
        where: { id: dto.visitId },
        select: { id: true, patientId: true, branchId: true },
      });
      if (!visit) throw this.notFound('visit_not_found', 'Visit not found');
      if (visit.patientId !== patient.id) {
        throw new BadRequestException({
          error: { code: 'validation_failed', message: 'visit_patient_mismatch: visit belongs to a different patient' },
        });
      }
      branchId = visit.branchId;
    } else {
      branchId = patient.createdByBranchId;
    }
    if (!branchId) {
      throw new UnprocessableEntityException({
        error: {
          code: 'invoice_branch_required',
          message: 'Cannot determine the invoice branch (no visit linked and no creator branch)',
        },
      });
    }

    const visible = this.scope.visibleBranchIds(principal);
    if (visible !== 'all' && !visible.includes(branchId)) {
      throw new ForbiddenException({
        error: { code: 'branch_forbidden', message: 'Branch is outside your scope' },
      });
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { taxRate: true },
    });
    if (!branch) {
      throw new UnprocessableEntityException({
        error: { code: 'invoice_branch_required', message: 'Invoice branch does not exist' },
      });
    }

    let totals: TotalsC;
    try {
      const itemsC = dto.items.map((i) => ({
        qty: i.qty,
        unitPriceC: toCents(i.unitPrice),
        discountC: toCents(i.discount ?? 0),
      }));
      totals = computeTotals(itemsC, toCents(dto.discount ?? 0), taxRateToBps(branch.taxRate));
    } catch (e) {
      throw this.validationFailed(e);
    }

    const invoice = await this.prisma.$transaction(async (tx) => {
      const created = await tx.invoice.create({
        data: {
          branchId,
          patientId: patient.id,
          visitId: dto.visitId ?? null,
          taxRate: branch.taxRate, // snapshot — never re-read later
          subtotal: centsToDecimal(totals.subtotalC),
          discount: centsToDecimal(totals.discountC),
          total: centsToDecimal(totals.totalC),
        },
      });
      await tx.invoiceItem.createMany({
        data: dto.items.map((i) => ({
          invoiceId: created.id,
          description: i.description,
          qty: i.qty,
          unitPrice: centsToDecimal(toCents(i.unitPrice)),
          discount: centsToDecimal(toCents(i.discount ?? 0)),
          itemType: i.itemType,
        })),
      });
      return created;
    });

    await this.audit.append({
      action: 'invoice.created',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'invoice',
      entityId: invoice.id,
      branchId,
      after: { id: invoice.id, total: centsToDecimal(totals.totalC), status: InvoiceStatus.OPEN },
    });
    return this.detailOrThrow(invoice.id);
  }

  /**
   * PATCH /invoices/{id} (SA/BA/REC; OPEN only -> 409 invoice_not_open):
   * full item replacement and/or a new invoice-level discount, recomputed
   * against the invoice's stored taxRate snapshot inside one transaction
   * (deleteMany + createMany). Audited invoice.updated.
   */
  async update(
    principal: StaffPrincipal,
    invoiceId: string,
    dto: UpdateInvoiceDto,
  ): Promise<InvoiceDetail> {
    const inv = await this.assertVisible(principal, invoiceId);
    if (inv.status !== InvoiceStatus.OPEN) {
      throw new ConflictException({
        error: { code: 'invoice_not_open', message: 'Only OPEN invoices can be updated' },
      });
    }
    if (dto.items === undefined && dto.discount === undefined) {
      throw new BadRequestException({
        error: { code: 'validation_failed', message: 'provide at least one of: items, discount' },
      });
    }

    let totals: TotalsC;
    let rows: InvoiceItemRow[];
    try {
      // Client-supplied toCents calls run INSIDE the try (same as create): a
      // >2-decimal amount is a 400 validation_failed, never an uncaught 500.
      const itemsC: ItemC[] = dto.items
        ? dto.items.map((i) => ({
            qty: i.qty,
            unitPriceC: toCents(i.unitPrice),
            discountC: toCents(i.discount ?? 0),
          }))
        : inv.items.map((i) => ({
            qty: i.qty,
            unitPriceC: decimalC(i.unitPrice),
            discountC: decimalC(i.discount),
          }));
      rows = (dto.items ?? inv.items).map((item, idx) => ({
        invoiceId,
        description: item.description,
        qty: item.qty,
        unitPrice: centsToDecimal(itemsC[idx].unitPriceC),
        discount: centsToDecimal(itemsC[idx].discountC),
        itemType: item.itemType,
      }));
      // The stored `discount` column is COMBINED (item + invoice-level). When the
      // patch omits `discount`, preserve the invoice-level part: stored combined
      // minus the item-level discounts of the currently stored items.
      const storedItemDiscountC = inv.items.reduce((acc, i) => acc + decimalC(i.discount), 0);
      const invoiceLevelC =
        dto.discount !== undefined
          ? toCents(dto.discount)
          : decimalC(inv.discount) - storedItemDiscountC;
      totals = computeTotals(itemsC, invoiceLevelC, taxRateToBps(inv.taxRate));
    } catch (e) {
      throw this.validationFailed(e);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.invoiceItem.deleteMany({ where: { invoiceId } });
      await tx.invoiceItem.createMany({ data: rows });
      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          subtotal: centsToDecimal(totals.subtotalC),
          discount: centsToDecimal(totals.discountC),
          total: centsToDecimal(totals.totalC),
        },
      });
    });

    await this.audit.append({
      action: 'invoice.updated',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'invoice',
      entityId: invoiceId,
      branchId: inv.branchId,
      after: { id: invoiceId, total: centsToDecimal(totals.totalC) },
    });
    return this.detailOrThrow(invoiceId);
  }

  /**
   * POST /invoices/{id}/payments (SA/BA/REC). One $transaction:
   * visibility 404 chain (outside) -> fast VOID/PAID check -> idempotent
   * replay (same key + same invoice + same amount -> existing row, replayed
   * = true -> HTTP 200, no new row; same key with different invoice or amount
   * -> 409 idempotency_conflict) -> `SELECT ... FOR UPDATE` row lock
   * (serializes concurrent payments on this invoice) -> post-lock status
   * re-check -> remaining-balance check -> insert payment -> R4 status
   * recompute -> issuedAt stamped once (when null). Audited payment.recorded.
   */
  async recordPayment(
    principal: StaffPrincipal,
    invoiceId: string,
    input: { amount: number; method: PaymentMethod; reference?: string },
    idempotencyKey?: string,
  ): Promise<{ row: PaymentRow; replayed: boolean }> {
    const inv = await this.assertVisible(principal, invoiceId);
    if (inv.status === InvoiceStatus.VOID) {
      throw this.conflict('invoice_void', 'VOID invoices cannot take payments');
    }
    if (inv.status === InvoiceStatus.PAID) {
      throw this.conflict('invoice_paid', 'Invoice is fully paid');
    }
    let amountC: number;
    try {
      amountC = toCents(input.amount);
    } catch (e) {
      throw this.validationFailed(e);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const key = idempotencyKey || undefined;
      if (key) {
        const existing = await tx.payment.findUnique({ where: { idempotencyKey: key } });
        if (existing) {
          if (existing.invoiceId !== invoiceId || decimalC(existing.amount) !== amountC) {
            throw this.conflict(
              'idempotency_conflict',
              'Idempotency key was already used with different data',
            );
          }
          return { row: this.toPaymentRow(existing), replayed: true };
        }
      }
      // Row lock: concurrent overpayment races serialize here (the losing
      // waiter re-reads netPaid below and gets payment_exceeds_balance).
      await tx.$queryRaw`SELECT id FROM "invoice" WHERE id = ${invoiceId} FOR UPDATE`;
      const fresh = await tx.invoice.findUnique({
        where: { id: invoiceId },
        select: { status: true, total: true, issuedAt: true },
      });
      if (!fresh) throw this.notFound('invoice_not_found', 'Invoice not found');
      if (fresh.status === InvoiceStatus.VOID) {
        throw this.conflict('invoice_void', 'VOID invoices cannot take payments');
      }
      if (fresh.status === InvoiceStatus.PAID) {
        throw this.conflict('invoice_paid', 'Invoice is fully paid');
      }
      const totalC = decimalC(fresh.total);
      const netPaidC = (await tx.payment.findMany({ where: { invoiceId }, select: { amount: true } }))
        .reduce((acc, p) => acc + decimalC(p.amount), 0);
      const remainingC = totalC - netPaidC;
      if (amountC <= 0) {
        throw new UnprocessableEntityException({
          error: { code: 'payment_amount_invalid', message: 'Payment amount must be > 0' },
        });
      }
      if (amountC > remainingC) {
        throw new UnprocessableEntityException({
          error: { code: 'payment_exceeds_balance', message: 'Payment exceeds the remaining balance' },
        });
      }
      const created = await tx.payment.create({
        data: {
          invoiceId,
          amount: centsToDecimal(amountC),
          method: input.method,
          reference: input.reference ?? null,
          recordedBy: principal.userId,
          idempotencyKey: key ?? null,
        },
      });
      const newNetC = netPaidC + amountC;
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { status: this.statusForNet(newNetC, totalC), issuedAt: fresh.issuedAt ?? new Date() },
      });
      return { row: this.toPaymentRow(created), replayed: false };
    });

    if (!result.replayed) {
      await this.audit.append({
        action: 'payment.recorded',
        actorId: principal.userId,
        actorRole: principal.role,
        entityType: 'invoice',
        entityId: invoiceId,
        branchId: inv.branchId,
        after: { invoiceId, amount: centsToDecimal(amountC), method: input.method },
      });
    }
    return result;
  }

  /**
   * POST /invoices/{id}/void (SA/BA only at the guard). One $transaction:
   * fast PAID/VOID check -> reason check -> row lock -> post-lock status
   * re-check -> auto-refund payment (amount = -netPaid, method OTHER,
   * reference 'auto-refund-on-void') when netPaid > 0 (R2/R4: a VOID invoice
   * never leaves the patient owing) -> status VOID + voidReason + voidBy +
   * issuedAt when null. Audited invoice.voided.
   */
  async voidInvoice(principal: StaffPrincipal, invoiceId: string, reason: string): Promise<InvoiceDetail> {
    const inv = await this.assertVisible(principal, invoiceId);
    if (inv.status === InvoiceStatus.PAID) {
      throw this.conflict('invoice_paid', 'PAID invoices cannot be voided');
    }
    if (inv.status === InvoiceStatus.VOID) {
      throw this.conflict('invoice_void', 'Invoice is already void');
    }
    if (!reason || reason.trim().length === 0) {
      throw new UnprocessableEntityException({
        error: { code: 'void_requires_reason', message: 'A reason is required to void an invoice' },
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "invoice" WHERE id = ${invoiceId} FOR UPDATE`;
      const fresh = await tx.invoice.findUnique({
        where: { id: invoiceId },
        select: { status: true, issuedAt: true },
      });
      if (!fresh) throw this.notFound('invoice_not_found', 'Invoice not found');
      if (fresh.status === InvoiceStatus.PAID) {
        throw this.conflict('invoice_paid', 'PAID invoices cannot be voided');
      }
      if (fresh.status === InvoiceStatus.VOID) {
        throw this.conflict('invoice_void', 'Invoice is already void');
      }
      const netPaidC = (await tx.payment.findMany({ where: { invoiceId }, select: { amount: true } }))
        .reduce((acc, p) => acc + decimalC(p.amount), 0);
      if (netPaidC > 0) {
        await tx.payment.create({
          data: {
            invoiceId,
            amount: centsToDecimal(-netPaidC),
            method: PaymentMethod.OTHER,
            reference: 'auto-refund-on-void',
            recordedBy: principal.userId,
          },
        });
      }
      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          status: InvoiceStatus.VOID,
          voidReason: reason,
          voidBy: principal.userId,
          issuedAt: fresh.issuedAt ?? new Date(),
        },
      });
    });

    await this.audit.append({
      action: 'invoice.voided',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'invoice',
      entityId: invoiceId,
      branchId: inv.branchId,
      after: { id: invoiceId, reason },
    });
    return this.detailOrThrow(invoiceId);
  }

  /**
   * POST /invoices/{id}/refund (SA/BA only at the guard). One $transaction:
   * amount check (422 refund_amount_invalid) -> fast VOID check -> row lock ->
   * post-lock status re-check -> netPaid - amount < 0 -> 422 refund_exceeds_paid
   * -> insert negative payment (method OTHER — the DTO carries no method) ->
   * R4 status recompute (net can fall back to OPEN). Audited invoice.refunded.
   */
  async refund(
    principal: StaffPrincipal,
    invoiceId: string,
    input: { amount: number; reference?: string },
  ): Promise<PaymentRow> {
    const inv = await this.assertVisible(principal, invoiceId);
    let amountC: number;
    try {
      amountC = toCents(input.amount);
    } catch (e) {
      throw this.validationFailed(e);
    }
    if (amountC <= 0) {
      throw new UnprocessableEntityException({
        error: { code: 'refund_amount_invalid', message: 'Refund amount must be > 0' },
      });
    }
    if (inv.status === InvoiceStatus.VOID) {
      throw this.conflict('invoice_void', 'VOID invoices cannot be refunded');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "invoice" WHERE id = ${invoiceId} FOR UPDATE`;
      const fresh = await tx.invoice.findUnique({
        where: { id: invoiceId },
        select: { status: true, total: true },
      });
      if (!fresh) throw this.notFound('invoice_not_found', 'Invoice not found');
      if (fresh.status === InvoiceStatus.VOID) {
        throw this.conflict('invoice_void', 'VOID invoices cannot be refunded');
      }
      const totalC = decimalC(fresh.total);
      const netPaidC = (await tx.payment.findMany({ where: { invoiceId }, select: { amount: true } }))
        .reduce((acc, p) => acc + decimalC(p.amount), 0);
      if (netPaidC - amountC < 0) {
        throw new UnprocessableEntityException({
          error: { code: 'refund_exceeds_paid', message: 'Refund exceeds the amount paid' },
        });
      }
      const row = await tx.payment.create({
        data: {
          invoiceId,
          amount: centsToDecimal(-amountC),
          method: PaymentMethod.OTHER,
          reference: input.reference ?? null,
          recordedBy: principal.userId,
        },
      });
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { status: this.statusForNet(netPaidC - amountC, totalC) },
      });
      return row;
    });

    await this.audit.append({
      action: 'invoice.refunded',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'invoice',
      entityId: invoiceId,
      branchId: inv.branchId,
      after: { invoiceId, amount: centsToDecimal(-amountC) },
    });
    return this.toPaymentRow(created);
  }

  /**
   * Auto-draft invoice (R5): called INSIDE the visit-complete transaction.
   * Skips (null) when an invoice already references the visit, OR when the
   * billing data needed for the draft is missing (doctorBranch fee, doctor
   * user): completing a visit is a clinical flow and a billing-data gap must
   * not fail it — a manual invoice can still be created for the visit, and
   * the existing-invoice skip above prevents a duplicate.
   * Otherwise creates an OPEN invoice (taxRate = branch snapshot) with one
   * CONSULTATION item at doctorBranch.consultationFee and one LAB item per
   * ordered lab order at the catalog price. Returns the new invoice id.
   */
  async createAutoDraftForVisit(tx: Prisma.TransactionClient, visit: Visit): Promise<string | null> {
    const existing = await tx.invoice.findFirst({ where: { visitId: visit.id }, select: { id: true } });
    if (existing) return null;

    const doctor = await tx.doctor.findUnique({ where: { id: visit.doctorId }, select: { userId: true } });
    const branch = await tx.branch.findUnique({ where: { id: visit.branchId }, select: { taxRate: true } });
    const doctorBranch = await tx.doctorBranch.findUnique({
      where: { doctorId_branchId: { doctorId: visit.doctorId, branchId: visit.branchId } },
    });
    if (!doctor || !branch || !doctorBranch) return null;
    const user = await tx.user.findUnique({ where: { id: doctor.userId }, select: { fullName: true } });
    const labOrders = await tx.labOrder.findMany({
      where: { visitId: visit.id },
      include: { labTest: { select: { nameAr: true, price: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const itemsC: ItemC[] = [
      { qty: 1, unitPriceC: decimalC(doctorBranch.consultationFee), discountC: 0 },
      ...labOrders.map((o) => ({ qty: 1, unitPriceC: decimalC(o.labTest.price), discountC: 0 })),
    ];
    const descriptions = [
      `استشارة — ${user?.fullName ?? ''}`,
      ...labOrders.map((o) => o.labTest.nameAr),
    ];
    const totals = computeTotals(itemsC, 0, taxRateToBps(branch.taxRate));

    const created = await tx.invoice.create({
      data: {
        branchId: visit.branchId,
        patientId: visit.patientId,
        visitId: visit.id,
        taxRate: branch.taxRate, // snapshot (R5)
        status: InvoiceStatus.OPEN,
        subtotal: centsToDecimal(totals.subtotalC),
        discount: centsToDecimal(totals.discountC),
        total: centsToDecimal(totals.totalC),
      },
    });
    await tx.invoiceItem.createMany({
      data: itemsC.map((i, idx) => ({
        invoiceId: created.id,
        description: descriptions[idx],
        qty: i.qty,
        unitPrice: centsToDecimal(i.unitPriceC),
        discount: centsToDecimal(i.discountC),
        itemType: idx === 0 ? InvoiceItemType.CONSULTATION : InvoiceItemType.LAB,
      })),
    });
    return created.id;
  }

  /** Fresh read after a write; the row was just created/updated so null is a logic bug. */
  private async detailOrThrow(invoiceId: string): Promise<InvoiceDetail> {
    const fresh = await this.loadInvoice(invoiceId);
    if (!fresh) throw this.notFound('invoice_not_found', 'Invoice not found');
    return this.toDetail(fresh);
  }

  /**
   * Load row, then the 404 chain: non-SA branch outside scope -> 404; DOC not
   * owning the invoice's visit (or no visit) -> 404. No existence leak.
   */
  private async assertVisible(principal: StaffPrincipal, invoiceId: string): Promise<InvoiceLoaded> {
    const inv = await this.loadInvoice(invoiceId);
    if (!inv) throw this.notFound('invoice_not_found', 'Invoice not found');
    if (principal.role === StaffRole.DOCTOR) {
      // invoice.visit?.doctorId is the Doctor row id; the principal carries the user id.
      const self = await this.prisma.doctor.findUnique({
        where: { userId: principal.userId },
        select: { id: true },
      });
      if (!inv.visit || !self || inv.visit.doctorId !== self.id) {
        throw this.notFound('invoice_not_found', 'Invoice not found');
      }
    }
    const visible = this.scope.visibleBranchIds(principal);
    if (visible !== 'all' && !visible.includes(inv.branchId)) {
      throw this.notFound('invoice_not_found', 'Invoice not found');
    }
    return inv;
  }

  private async loadInvoice(invoiceId: string): Promise<InvoiceLoaded | null> {
    return this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        patient: { select: { id: true, userId: true, fullNameAr: true, mobile: true } },
        visit: { select: { id: true, doctorId: true } },
        items: { orderBy: { createdAt: 'asc' } },
        payments: { orderBy: { createdAt: 'asc' } },
      },
    });
  }

  private money(d: Prisma.Decimal): string {
    return centsToDecimal(decimalC(d));
  }

  /** R4: netPaid <= 0 -> OPEN; 0 < netPaid < total -> PARTIALLY_PAID; else PAID. */
  private statusForNet(netPaidC: number, totalC: number): InvoiceStatus {
    if (netPaidC <= 0) return InvoiceStatus.OPEN;
    if (netPaidC < totalC) return InvoiceStatus.PARTIALLY_PAID;
    return InvoiceStatus.PAID;
  }

  private toPaymentRow(p: {
    id: string;
    amount: Prisma.Decimal;
    method: string;
    reference: string | null;
    recordedBy: string;
    createdAt: Date;
  }): PaymentRow {
    return {
      id: p.id,
      amount: this.money(p.amount),
      method: p.method,
      reference: p.reference,
      recordedBy: p.recordedBy,
      createdAt: p.createdAt,
    };
  }

  private toListItem(inv: InvoiceListSource): InvoiceListItem {
    const paidC = inv.payments.reduce((acc, p) => acc + decimalC(p.amount), 0);
    const totalC = decimalC(inv.total);
    return {
      id: inv.id,
      status: inv.status,
      currency: inv.currency,
      subtotal: this.money(inv.subtotal),
      discount: this.money(inv.discount),
      total: this.money(inv.total),
      paid: centsToDecimal(paidC),
      balance: centsToDecimal(Math.max(0, totalC - paidC)),
      createdAt: inv.createdAt,
      issuedAt: inv.issuedAt,
      patient: { fullNameAr: inv.patient.fullNameAr, mobile: inv.patient.mobile },
    };
  }

  private toDetail(inv: InvoiceLoaded): InvoiceDetail {
    return {
      ...this.toListItem(inv),
      branchId: inv.branchId,
      visitId: inv.visitId,
      taxRate: centsToDecimal(taxRateToBps(inv.taxRate)),
      voidReason: inv.voidReason,
      voidBy: inv.voidBy,
      items: inv.items.map((i) => ({
        id: i.id,
        description: i.description,
        qty: i.qty,
        unitPrice: this.money(i.unitPrice),
        discount: this.money(i.discount),
        itemType: i.itemType,
      })),
      payments: inv.payments.map((p) => ({
        id: p.id,
        amount: this.money(p.amount),
        method: p.method,
        reference: p.reference,
        recordedBy: p.recordedBy,
        createdAt: p.createdAt,
      })),
    };
  }

  private notFound(code: string, message: string) {
    return new NotFoundException({ error: { code, message } });
  }

  private conflict(code: string, message: string) {
    return new ConflictException({ error: { code, message } });
  }

  /** Task-4 math errors carry the stable substrings (no_items, invalid_qty, ...) in their message. */
  private validationFailed(err: unknown) {
    const message = err instanceof Error ? err.message : 'invalid input';
    return new BadRequestException({ error: { code: 'validation_failed', message } });
  }
}
