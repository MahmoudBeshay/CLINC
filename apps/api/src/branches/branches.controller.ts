import { Controller, Get, Param, Req, UseGuards } from '@nestjs/common';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffRole } from '@prisma/client';
import { BranchesService } from './branches.service';

/**
 * Branch management (docs/02-roles-permissions.md: "Manage branches" = super admin;
 * branch admins list their own branch for operational views).
 * Phase 0: read endpoints. Create/edit (super admin) lands with the admin CRUD increment.
 */
@Controller('admin/branches')
@UseGuards(StaffJwtGuard, RolesGuard)
@Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
export class BranchesController {
  constructor(private readonly branches: BranchesService) {}

  @Get()
  async list(@Req() req: { user: { userId: string; role: StaffRole; branchIds: string[] } }) {
    return { data: await this.branches.list(req.user) };
  }

  @Get(':branchId')
  async get(
    @Param('branchId') branchId: string,
    @Req() req: { user: { userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.branches.get(req.user, branchId) };
  }
}
