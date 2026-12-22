import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { CreateLabTestDto, UpdateLabTestDto } from './labs.dto';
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
