import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { Response } from 'express';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { BillingService } from './billing.service';
import { CreateInvoiceDto, RecordPaymentDto, RefundDto, UpdateInvoiceDto, VoidInvoiceDto } from './billing.dto';

/**
 * Billing (Phase 3, Tasks 5+6):
 * GET /invoices (SA/BA/REC branch-scoped; DOC only invoices of their own
 * visits), GET /invoices/{id} (same access as list), POST /invoices
 * (SA/BA/REC — DOC 403), PATCH /invoices/{id} (SA/BA/REC, OPEN only),
 * POST /invoices/{id}/payments (SA/BA/REC; optional Idempotency-Key),
 * POST /invoices/{id}/void + /refund (SA/BA only). Money is recomputed
 * server-side; the client never sends totals.
 */
@Controller('invoices')
@UseGuards(StaffJwtGuard, RolesGuard)
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get()
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async list(
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Req() req?: { user: StaffPrincipal },
  ) {
    if (!req?.user) throw new Error('principal missing');
    return this.billing.list(req.user, {
      status,
      page: positiveInt(page, 1),
      perPage: positiveInt(perPage, 20, 100), // cap: one page never fetches unbounded rows
    });
  }

  @Get(':id')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async detail(@Param('id') id: string, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.billing.detail(req.user, id) };
  }

  @Post()
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async create(@Body() dto: CreateInvoiceDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.billing.create(req.user, dto) };
  }

  @Patch(':id')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateInvoiceDto,
    @Req() req: { user: StaffPrincipal },
  ) {
    return { data: await this.billing.update(req.user, id, dto) };
  }

  /**
   * Idempotent: replay (same key + invoice + amount) returns the stored row
   * with HTTP 200 and no new row — hence the explicit @Res status switch.
   */
  @Post(':id/payments')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async recordPayment(
    @Param('id') id: string,
    @Body() dto: RecordPaymentDto,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
    @Req() req: { user: StaffPrincipal },
    @Res() res: Response,
  ) {
    const { row, replayed } = await this.billing.recordPayment(
      req.user,
      id,
      { amount: dto.amount, method: dto.method, reference: dto.reference },
      idempotencyKey || undefined,
    );
    res.status(replayed ? 200 : 201).json({ data: row });
  }

  @Post(':id/void')
  @HttpCode(200)
  @Roles(StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async voidInvoice(
    @Param('id') id: string,
    @Body() dto: VoidInvoiceDto,
    @Req() req: { user: StaffPrincipal },
  ) {
    return { data: await this.billing.voidInvoice(req.user, id, dto.reason ?? '') };
  }

  @Post(':id/refund')
  @Roles(StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async refund(
    @Param('id') id: string,
    @Body() dto: RefundDto,
    @Req() req: { user: StaffPrincipal },
  ) {
    return { data: await this.billing.refund(req.user, id, { amount: dto.amount, reference: dto.reference }) };
  }
}

/** Query-string int with fallback (garbage -> fallback, never NaN/500); an optional `cap` bounds the result. */
function positiveInt(value: string | undefined, fallback: number, cap?: number): number {
  const n = value === undefined ? fallback : Number(value);
  const v = Number.isInteger(n) && n > 0 ? n : fallback;
  return cap === undefined ? v : Math.min(v, cap);
}
