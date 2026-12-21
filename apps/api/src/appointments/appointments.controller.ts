import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { PortalJwtGuard } from '../auth/portal.guard';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { AvailabilityService } from './availability.service';
import { AppointmentsService } from './appointments.service';
import { BookAppointmentDto } from './appointments.dto';

export class ChangeStatusDto {
  @IsIn(['SCHEDULED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED', 'NO_SHOW'])
  status!: string;

  @IsOptional()
  @IsString()
  cancelReason?: string;
}

type AnyPrincipal = StaffPrincipal | { type: 'patient'; userId: string };

/**
 * Appointments (docs/06-api-design.md): availability (Task 6), booking (Task 7).
 */
@Controller()
@UseGuards(PortalJwtGuard)
export class AppointmentsController {
  constructor(
    private readonly availability: AvailabilityService,
    private readonly appointments: AppointmentsService,
  ) {}

  @Get('appointments')
  async list(
    @Query('date') date?: string,
    @Query('branch') branch?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Req() req?: { user: AnyPrincipal },
  ) {
    if (!req?.user || req.user.type !== 'staff') {
      throw new ForbiddenException({ error: { code: 'forbidden', message: 'Staff only' } });
    }
    return this.appointments.listStaff(req.user, {
      date,
      branch,
      status,
      page: page ? Number(page) : undefined,
      perPage: perPage ? Number(perPage) : undefined,
    });
  }

  @Get('appointments/today')
  async today(@Req() req?: { user: AnyPrincipal }) {
    if (!req?.user || req.user.type !== 'staff') {
      throw new ForbiddenException({ error: { code: 'forbidden', message: 'Staff only' } });
    }
    return this.appointments.todayStaff(req.user);
  }

  @Post('appointments')
  async book(@Body() dto: BookAppointmentDto, @Req() req: { user: AnyPrincipal }) {
    return { data: await this.appointments.book(req.user, dto) };
  }

  @Patch('appointments/:id/status')
  async changeStatus(
    @Param('id') id: string,
    @Body() dto: ChangeStatusDto,
    @Req() req: { user: AnyPrincipal },
  ) {
    return { data: await this.appointments.changeStatus(req.user, id, dto) };
  }

  @Get('doctors/:doctorUserId/availability')
  async doctorAvailability(
    @Param('doctorUserId') doctorUserId: string,
    @Query('date') date: string,
    @Query('branch') branch?: string,
    @Req() req?: { user: AnyPrincipal },
  ) {
    if (!req?.user) throw new Error('principal missing');
    return { data: await this.availability.availability(doctorUserId, date, branch, req.user) };
  }
}
