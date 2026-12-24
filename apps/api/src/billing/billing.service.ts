import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InvoiceItemType, InvoiceStatus, Prisma, StaffRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { ItemC, TotalsC, centsToDecimal, computeTotals, taxRateToBps, toCents } from './invoice-math';
import {
  CreateInvoiceDto,
  InvoiceDetail,
  InvoiceListItem,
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

  /** Task-4 math errors carry the stable substrings (no_items, invalid_qty, ...) in their message. */
  private validationFailed(err: unknown) {
    const message = err instanceof Error ? err.message : 'invalid input';
    return new BadRequestException({ error: { code: 'validation_failed', message } });
  }
}
