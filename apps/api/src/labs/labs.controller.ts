import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { CreateLabOrderDto, CreateLabTestDto, EnterLabResultDto, LabQueueQueryDto, UpdateLabTestDto } from './labs.dto';
import { LabsService } from './labs.service';

/**
 * Lab catalog (Phase 2, Task 6; docs/01-prd.md F6):
 * GET /lab-tests?search= (SA/BA/DOC — active only),
 * POST /lab-tests + PATCH /lab-tests/{id} (SA/BA only; deactivation via
 * active:false, no delete). The catalog is clinic-wide (lab_test has no
 * branchId), so no branch scope is applied.
 */
@Controller('lab-tests')
@UseGuards(StaffJwtGuard, RolesGuard)
export class LabsController {
  constructor(private readonly labs: LabsService) {}

  @Get()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR)
  async list(@Query('search') search?: string) {
    return { data: await this.labs.list(search) };
  }

  @Post()
  @HttpCode(200)
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async create(@Body() dto: CreateLabTestDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.labs.create(dto, req.user) };
  }

  @Patch(':id')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async update(@Param('id') id: string, @Body() dto: UpdateLabTestDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.labs.update(id, dto, req.user) };
  }
}

/**
 * Lab orders (Phase 2, Task 7; docs/01-prd.md F6):
 * POST /labs/orders { visitId, labTestId } -> 201 LabOrderDto. DOCTOR (own
 * in_progress visit) ONLY per the access matrix — SA/BA/REC all 403.
 * The guard accepts any staff; LabsService.order enforces the check chain
 * 404 visit_not_found -> 404 lab_test_inactive -> 409 visit_completed ->
 * 403 forbidden / visit_foreign. (Nest's POST default status is 201.)
 */
@Controller('labs')
@UseGuards(StaffJwtGuard, RolesGuard)
export class LabsOrdersController {
  constructor(private readonly labs: LabsService) {}

  @Post('orders')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async order(@Body() dto: CreateLabOrderDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.labs.order(dto, req.user) };
  }

  /**
   * GET /labs/queue?status=ordered|result_ready (Task 8) — the lab work queue.
   * SA and DOC see all branches; BA/REC only their own (service-side scope).
   */
  @Get('queue')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN, StaffRole.RECEPTIONIST, StaffRole.DOCTOR)
  async queue(@Query() q: LabQueueQueryDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.labs.queue(q.status, req.user) };
  }

  /**
   * POST /labs/orders/{id}/result (Task 8) -> 201 LabOrderDto. SA / BA(B) /
   * REC(B) / DOC; branch-invisible = 404. Service check chain: 404 -> 409
   * lab_result_exists -> 422 lab_result_type_mismatch. Notifies the patient's
   * portal user (best-effort) and audits lab.result_entered.
   */
  @Post('orders/:id/result')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN, StaffRole.RECEPTIONIST, StaffRole.DOCTOR)
  async enterResult(@Param('id') id: string, @Body() dto: EnterLabResultDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.labs.enterResult(id, dto, req.user) };
  }
}
