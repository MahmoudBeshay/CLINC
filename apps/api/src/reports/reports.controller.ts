import { Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { Response } from 'express';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { RolesGuard } from '../rbac/roles.guard';
import { toCsv } from './csv';
import { ByDoctorRow, LabRow, ReportsService, RevenueRow, UnpaidRow } from './reports.service';

type ReportName = 'revenue' | 'by-doctor' | 'unpaid' | 'lab';

/** CSV header rows — the report object keys, in order (pinned by the brief). */
const COLUMNS: Record<ReportName, readonly string[]> = {
  revenue: ['date', 'netEgp'],
  'by-doctor': ['doctorId', 'doctorName', 'netEgp'],
  unpaid: ['invoiceId', 'patientNameAr', 'status', 'total', 'paid', 'balance', 'createdAt'],
  lab: ['invoiceId', 'patientNameAr', 'item', 'amount', 'invoiceStatus', 'issuedAt'],
};

/**
 * Reports (Phase 3, Task 7): SA/BA only (R10 — REC/DOC/PAT get 403 at the
 * guard). Each route serves JSON ({ data: ... }) by default and, with
 * &format=csv, an attachment download: text/csv; charset=utf-8, UTF-8 BOM
 * prefix, header row, 2-dp money strings. Per-role branch scoping is
 * applied in the service (R10).
 */
@Controller('reports')
@UseGuards(StaffJwtGuard, RolesGuard)
@Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('revenue')
  async revenue(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('branch') branch?: string,
    @Query('format') format?: string,
    @Req() req?: { user: StaffPrincipal },
    @Res() res?: Response,
  ) {
    const rows: RevenueRow[] = await this.reports.revenue(this.principal(req), { from, to, branch });
    this.respond(res, 'revenue', rows, from, to, format);
  }

  @Get('by-doctor')
  async byDoctor(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('branch') branch?: string,
    @Query('format') format?: string,
    @Req() req?: { user: StaffPrincipal },
    @Res() res?: Response,
  ) {
    const rows: ByDoctorRow[] = await this.reports.byDoctor(this.principal(req), { from, to, branch });
    this.respond(res, 'by-doctor', rows, from, to, format);
  }

  @Get('unpaid')
  async unpaid(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('branch') branch?: string,
    @Query('format') format?: string,
    @Req() req?: { user: StaffPrincipal },
    @Res() res?: Response,
  ) {
    const rows: UnpaidRow[] = await this.reports.unpaid(this.principal(req), { from, to, branch });
    this.respond(res, 'unpaid', rows, from, to, format);
  }

  @Get('lab')
  async lab(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('branch') branch?: string,
    @Query('format') format?: string,
    @Req() req?: { user: StaffPrincipal },
    @Res() res?: Response,
  ) {
    const rows: LabRow[] = await this.reports.lab(this.principal(req), { from, to, branch });
    this.respond(res, 'lab', rows, from, to, format);
  }

  private respond(
    res: Response | undefined,
    name: ReportName,
    rows: ReadonlyArray<Record<string, string | number | Date | null>>,
    from: string | undefined,
    to: string | undefined,
    format: string | undefined,
  ): void {
    if (!res) throw new Error('response missing');
    if (format !== 'csv') {
      res.status(200).json({ data: rows });
      return;
    }
    const filename = from !== undefined && to !== undefined ? `${name}-${from}-${to}.csv` : `${name}.csv`;
    res
      .set('Content-Type', 'text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="${filename}"`)
      .status(200)
      .send(`\uFEFF${toCsv(COLUMNS[name], rows)}`);
  }

  private principal(req: { user?: StaffPrincipal } | undefined): StaffPrincipal {
    if (!req?.user) throw new Error('principal missing');
    return req.user;
  }
}
