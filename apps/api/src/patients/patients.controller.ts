import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffRole } from '@prisma/client';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { CreatePatientDto, UpdatePatientDto } from './patients.dto';
import { PatientsService } from './patients.service';

/**
 * Staff-side patients (docs/06-api-design.md):
 * GET /patients (REC/BA/DOC), POST /patients (REC/BA),
 * GET /patients/{id} (REC/BA/DOC — access logged), PATCH /patients/{id} (REC/BA),
 * GET /patients/{id}/timeline (SA/BA/DOC — REC 403, Task 9).
 */
@Controller('patients')
@UseGuards(StaffJwtGuard, RolesGuard)
export class PatientsController {
  constructor(private readonly patients: PatientsService) {}

  @Get()
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async list(
    @Query('search') search?: string,
    @Query('branch') branch?: string,
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Req() req?: { user: StaffPrincipal },
  ) {
    if (!req?.user) throw new Error('principal missing');
    return this.patients.search(req.user, {
      search,
      branch,
      page: page ? Number(page) : undefined,
      perPage: perPage ? Number(perPage) : undefined,
    });
  }

  @Post()
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async create(@Body() dto: CreatePatientDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.patients.create(req.user, dto) };
  }

  @Get(':id')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async get(@Param('id') id: string, @Req() req: { user: StaffPrincipal; ip?: string }) {
    return { data: await this.patients.get(req.user, id, req.ip) };
  }

  /**
   * Patient 360 timeline (Task 9): SA / BA (entries from their branch) /
   * DOC (any patient, all branches). REC 403. Audited patient.timeline_viewed.
   */
  @Get(':id/timeline')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR)
  async timeline(@Param('id') id: string, @Req() req: { user: StaffPrincipal; ip?: string }) {
    return { data: await this.patients.timeline(req.user, id, req.ip) };
  }

  @Patch(':id')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async update(@Param('id') id: string, @Body() dto: UpdatePatientDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.patients.update(req.user, id, dto) };
  }
}
