import { ForbiddenException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { InvoiceItemType, InvoiceStatus, Prisma, StaffRole } from '@prisma/client';
import { centsToDecimal, toCents } from '../billing/invoice-math';
import { PrismaService } from '../prisma/prisma.service';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { addDays, cairoDate, toCairoDayKey } from '../slots/cairo-tz';

/**
 * Reports (Phase 3, Task 7): revenue / by-doctor / unpaid / lab.
 *
 * MVP scale: fetch-then-aggregate in TS — no raw SQL (brief's approach).
 * All date grouping is on the CAIRO calendar day (Africa/Cairo = fixed
 * UTC+3) via the shared slots/cairo-tz helpers — the same day logic the
 * scheduler uses. Range rule: createdAt >= cairoDate(from) and
 * < addDays(cairoDate(to), 1) (exclusive end covers the whole Cairo day).
 *
 * Scope (R10): SA — optional ?branch= (any branch; unknown id simply yields
 * an empty result, never an error); BA — forced to the caller's branches,
 * ?branch= outside the scope -> 403 branch_forbidden, omitted -> all of the
 * caller's branches. REC/DOC/PAT never reach here (403 at the guard).
 * Money: integer centimes via the Task-4 invoice-math helpers only.
 */
export interface ReportQuery {
  from?: string;
  to?: string;
  branch?: string;
}

export type RevenueRow = {
  date: string;
  netEgp: string;
};

export type ByDoctorRow = {
  doctorId: string;
  doctorName: string;
  netEgp: string;
};

export type UnpaidRow = {
  invoiceId: string;
  patientNameAr: string;
  status: InvoiceStatus;
  total: string;
  paid: string;
  balance: string;
  createdAt: Date;
};

export type LabRow = {
  invoiceId: string;
  patientNameAr: string;
  item: string;
  amount: string;
  invoiceStatus: InvoiceStatus;
  issuedAt: Date | null;
};

/** A verified Cairo day bound. */
interface CairoRange {
  from: Date; // cairoDate(from) — inclusive
  toExclusive: Date; // addDays(cairoDate(to), 1)
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' -> Cairo-midnight UTC instant, or null when malformed / not a real calendar date. */
function cairoMidnight(value: string): Date | null {
  if (!DAY_RE.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  // Round-trip through toCairoDayKey rejects impossible dates (e.g. 2026-02-30):
  // JS Date rollover would silently map them to a different day.
  const probe = cairoDate(y, m, d);
  return toCairoDayKey(probe) === value ? probe : null;
}

/** Stored money is 2-dp (max 12.2 digits) — safe as a double; same convention as BillingService.decimalC. */
function decimalC(d: Prisma.Decimal): number {
  return toCents(d.toNumber());
}

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * GET /reports/revenue — net payments per Cairo day (refunds negative),
   * only invoices in scope. No row for days with no payments.
   */
  async revenue(principal: StaffPrincipal, q: ReportQuery): Promise<RevenueRow[]> {
    const range = this.requireRange(q);
    const payments = await this.prisma.payment.findMany({
      where: {
        createdAt: { gte: range.from, lt: range.toExclusive },
        invoice: this.branchScopeWhere(principal, q.branch),
      },
      select: { amount: true, createdAt: true },
    });

    const netByDay = new Map<string, number>();
    for (const p of payments) {
      const day = toCairoDayKey(p.createdAt);
      netByDay.set(day, (netByDay.get(day) ?? 0) + decimalC(p.amount));
    }
    return [...netByDay.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, netC]) => ({ date, netEgp: centsToDecimal(netC) }));
  }

  /**
   * GET /reports/by-doctor — payments -> invoice -> visit -> doctor.
   * Visit-less invoices are excluded (their revenue is still in /revenue).
   */
  async byDoctor(principal: StaffPrincipal, q: ReportQuery): Promise<ByDoctorRow[]> {
    const range = this.requireRange(q);
    const payments = await this.prisma.payment.findMany({
      where: {
        createdAt: { gte: range.from, lt: range.toExclusive },
        invoice: { ...this.branchScopeWhere(principal, q.branch), visitId: { not: null } },
      },
      select: { amount: true, invoice: { select: { visitId: true } } },
    });
    if (payments.length === 0) return [];

    const visits = await this.prisma.visit.findMany({
      where: { id: { in: payments.map((p) => p.invoice.visitId as string) } },
      select: { id: true, doctorId: true },
    });
    const doctorOfVisit = new Map(visits.map((v) => [v.id, v.doctorId]));

    const netByDoctor = new Map<string, number>();
    for (const p of payments) {
      const doctorId = doctorOfVisit.get(p.invoice.visitId as string);
      if (!doctorId) continue;
      netByDoctor.set(doctorId, (netByDoctor.get(doctorId) ?? 0) + decimalC(p.amount));
    }

    const doctors = await this.prisma.doctor.findMany({
      where: { id: { in: [...netByDoctor.keys()] } },
      include: { user: { select: { fullName: true } } },
    });
    const nameOfDoctor = new Map(doctors.map((d) => [d.id, d.user.fullName]));
    return [...netByDoctor.entries()].map(([doctorId, netC]) => ({
      doctorId,
      doctorName: nameOfDoctor.get(doctorId) ?? '',
      netEgp: centsToDecimal(netC),
    }));
  }

  /**
   * GET /reports/unpaid — OPEN/PARTIALLY_PAID invoices, createdAt desc.
   * Optional from/to filter on invoice.createdAt.
   */
  async unpaid(principal: StaffPrincipal, q: ReportQuery): Promise<UnpaidRow[]> {
    const range = this.optionalRange(q);
    const rows = await this.prisma.invoice.findMany({
      where: {
        ...this.branchScopeWhere(principal, q.branch),
        status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PARTIALLY_PAID] },
        ...(range ? { createdAt: { gte: range.from, lt: range.toExclusive } } : {}),
      },
      include: {
        patient: { select: { fullNameAr: true } },
        payments: { select: { amount: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((inv) => {
      const totalC = decimalC(inv.total);
      const paidC = inv.payments.reduce((acc, p) => acc + decimalC(p.amount), 0);
      return {
        invoiceId: inv.id,
        patientNameAr: inv.patient.fullNameAr,
        status: inv.status,
        total: centsToDecimal(totalC),
        paid: centsToDecimal(paidC),
        balance: centsToDecimal(Math.max(0, totalC - paidC)),
        createdAt: inv.createdAt,
      };
    });
  }

  /**
   * GET /reports/lab — LAB lines of non-VOID invoices whose
   * (issuedAt ?? createdAt) falls in the Cairo-day range. Per-line net is
   * R9: qty * unitPrice - item discount (2-dp string).
   */
  async lab(principal: StaffPrincipal, q: ReportQuery): Promise<LabRow[]> {
    const range = this.requireRange(q);
    const invoices = await this.prisma.invoice.findMany({
      where: {
        ...this.branchScopeWhere(principal, q.branch),
        status: { not: InvoiceStatus.VOID },
        // issuedAt ?? createdAt in [from, toExclusive) — OR is the exact
        // SQL equivalent of the COALESCE filter.
        OR: [
          { issuedAt: { gte: range.from, lt: range.toExclusive } },
          { issuedAt: null, createdAt: { gte: range.from, lt: range.toExclusive } },
        ],
      },
      include: {
        patient: { select: { fullNameAr: true } },
        items: { where: { itemType: InvoiceItemType.LAB }, orderBy: { createdAt: 'asc' } },
      },
    });
    const rows: LabRow[] = [];
    for (const inv of invoices) {
      for (const item of inv.items) {
        const netC = item.qty * decimalC(item.unitPrice) - decimalC(item.discount); // R9
        rows.push({
          invoiceId: inv.id,
          patientNameAr: inv.patient.fullNameAr,
          item: item.description,
          amount: centsToDecimal(netC),
          invoiceStatus: inv.status,
          issuedAt: inv.issuedAt,
        });
      }
    }
    return rows;
  }

  /**
   * Parse + validate a required Cairo-day range (revenue / by-doctor / lab).
   * Missing from or to -> 422 report_requires_range; malformed / impossible
   * date or from > to -> 422 date_range_invalid.
   */
  private requireRange(q: ReportQuery): CairoRange {
    const range = this.optionalRange(q);
    if (!range) {
      throw new UnprocessableEntityException({
        error: { code: 'report_requires_range', message: 'from and to (YYYY-MM-DD) are required' },
      });
    }
    return range;
  }

  /**
   * Parse + validate an optional Cairo-day range (unpaid). Both omitted ->
   * undefined (no filter); exactly one given -> 422 report_requires_range
   * (the range is a pair); otherwise same validation as the required form.
   */
  private optionalRange(q: ReportQuery): CairoRange | undefined {
    if (q.from === undefined || q.to === undefined) {
      if (q.from === undefined && q.to === undefined) return undefined;
      throw new UnprocessableEntityException({
        error: { code: 'report_requires_range', message: 'from and to (YYYY-MM-DD) are required as a pair' },
      });
    }
    const from = cairoMidnight(q.from);
    const to = cairoMidnight(q.to);
    if (!from || !to || from > to) {
      throw new UnprocessableEntityException({
        error: { code: 'date_range_invalid', message: `Invalid Cairo day range: ${q.from} .. ${q.to}` },
      });
    }
    return { from, toExclusive: addDays(to, 1) };
  }

  /**
   * R10 branch scope as a Prisma where fragment. SA: ?branch= optional
   * (unknown id -> empty result, by design). BA: ?branch= must be one of
   * the caller's branches (else 403 branch_forbidden); omitted -> all of
   * the caller's branches. (REC/DOC never reach this — 403 at the guard.)
   */
  private branchScopeWhere(
    principal: StaffPrincipal,
    branch: string | undefined,
  ): { branchId: string | { in: string[] } } | Record<string, never> {
    if (principal.role === StaffRole.SUPER_ADMIN) {
      return branch !== undefined ? { branchId: branch } : {};
    }
    if (branch !== undefined) {
      if (!principal.branchIds.includes(branch)) {
        throw new ForbiddenException({
          error: { code: 'branch_forbidden', message: 'Branch is outside your scope' },
        });
      }
      return { branchId: branch };
    }
    return { branchId: { in: principal.branchIds } };
  }
}
