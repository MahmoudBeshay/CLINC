import { Body, Controller, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffRole } from '@prisma/client';
import { StaffService } from './staff.service';
import { CreateStaffDto, UpdateStaffDto } from './staff.dto';

/**
 * Staff management (docs/02-roles-permissions.md "Manage staff users & roles":
 * super admin = all; branch admin = own branch, non-admin roles only).
 */
@Controller('admin/staff')
@UseGuards(StaffJwtGuard, RolesGuard)
@Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  async list(@Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } }) {
    return { data: await this.staff.list(req.user) };
  }

  @Post()
  async create(
    @Body() dto: CreateStaffDto,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.staff.create(req.user, dto) };
  }

  @Patch(':userId')
  async update(
    @Param('userId') userId: string,
    @Body() dto: UpdateStaffDto,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.staff.update(req.user, userId, dto) };
  }
}
