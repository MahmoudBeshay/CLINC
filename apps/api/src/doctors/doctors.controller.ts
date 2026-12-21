import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffRole } from '@prisma/client';
import { DoctorsService } from './doctors.service';
import { CreateDoctorDto } from '../staff/staff.dto';
import { CreateScheduleDto } from './doctors.dto';

/**
 * Doctor profiles & schedules (docs/02-roles-permissions.md):
 * manage = super admin / branch admin (own branches); doctors view own schedule.
 */
@Controller('admin/doctors')
@UseGuards(StaffJwtGuard, RolesGuard)
export class DoctorsController {
  constructor(private readonly doctors: DoctorsService) {}

  @Get()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async list(@Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } }) {
    return { data: await this.doctors.list(req.user) };
  }

  @Post()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async create(
    @Body() dto: CreateDoctorDto,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.doctors.create(req.user, dto) };
  }

  @Get('me/schedules')
  @Roles(StaffRole.DOCTOR)
  async ownSchedules(@Req() req: { user: { userId: string } }) {
    return { data: await this.doctors.ownSchedules(req.user.userId) };
  }

  @Post(':doctorUserId/schedules')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN)
  async addSchedule(
    @Param('doctorUserId') doctorUserId: string,
    @Body() dto: CreateScheduleDto,
    @Req() req: { user: { type: 'staff'; userId: string; role: StaffRole; branchIds: string[] } },
  ) {
    return { data: await this.doctors.addSchedule(req.user, doctorUserId, dto) };
  }
}
