import { Body, Controller, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffRole } from '@prisma/client';
import { BranchesService } from './branches.service';
import { CreateBranchDto, UpdateBranchDto } from './branches.dto';

/**
 * Branch management (docs/02-roles-permissions.md):
 * - list: super admin (all) / branch admin (own)
 * - create/edit: super admin only
 */
@Controller('admin/branches')
@UseGuards(StaffJwtGuard, RolesGuard)
export class BranchesController {
  constructor(private readonly branches: BranchesService) {}

  @Get()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async list(@Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } }) {
    return { data: await this.branches.list(req.user) };
  }

  @Get(':branchId')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async get(
    @Param('branchId') branchId: string,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.branches.get(req.user, branchId) };
  }

  @Post()
  @Roles(StaffRole.SUPER_ADMIN)
  async create(
    @Body() dto: CreateBranchDto,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.branches.create(req.user, dto) };
  }

  @Patch(':branchId')
  @Roles(StaffRole.SUPER_ADMIN)
  async update(
    @Param('branchId') branchId: string,
    @Body() dto: UpdateBranchDto,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.branches.update(req.user, branchId, dto) };
  }
}
