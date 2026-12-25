import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { BillingService } from '../billing/billing.service';
import { PatientJwtGuard } from './patient-jwt.guard';
import { PatientsService } from './patients.service';

/**
 * Patient portal self-reads (Phase 3, Task 11; docs/01-prd.md F9,
 * docs/06-api-design.md):
 * - GET /me/timeline: own visits (startedAt desc, cap 50) with diagnoses,
 *   prescription lines and lab results.
 * - GET /me/invoices: own invoices (createdAt desc, cap 100) with paid/balance.
 * Patient tokens only — staff tokens are 401 (guard type check, ADR-0005).
 * Both are own-data reads: 404-style self-scope (never 403), no audit rows.
 */
@Controller('me')
@UseGuards(PatientJwtGuard)
export class PatientPortalController {
  constructor(
    private readonly patients: PatientsService,
    private readonly billing: BillingService,
  ) {}

  @Get('timeline')
  async timeline(@Req() req: { user: { type: 'patient'; userId: string } }) {
    return { data: await this.patients.patientTimeline(req.user.userId) };
  }

  @Get('invoices')
  async invoices(@Req() req: { user: { type: 'patient'; userId: string } }) {
    return { data: await this.billing.patientInvoiceList(req.user.userId) };
  }
}
