import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { PortalJwtGuard } from '../auth/portal.guard';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { AvailabilityService } from './availability.service';
import { AppointmentsService } from './appointments.service';
import { BookAppointmentDto } from './appointments.dto';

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

  @Post('appointments')
  async book(@Body() dto: BookAppointmentDto, @Req() req: { user: AnyPrincipal }) {
    return { data: await this.appointments.book(req.user, dto) };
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
