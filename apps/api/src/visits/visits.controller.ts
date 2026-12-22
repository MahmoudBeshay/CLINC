import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { OpenWalkInVisitDto } from './visits.dto';
import { VisitsService } from './visits.service';

/**
 * Visits (docs/06-api-design.md Phase 2):
 * POST /visits (walk-in, REC/BA/DOC/SA), GET /visits/{id} (DOC own / BA branch / SA).
 */
@Controller('visits')
@UseGuards(StaffJwtGuard, RolesGuard)
export class VisitsController {
  constructor(private readonly visits: VisitsService) {}

  @Post()
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async openWalkIn(@Body() dto: OpenWalkInVisitDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.visits.openWalkIn(req.user, dto) };
  }

  @Get(':id')
  @Roles(StaffRole.DOCTOR, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async get(@Param('id') id: string, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.visits.get(id, req.user) };
  }
}
