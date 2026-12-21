import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { PortalJwtGuard } from '../auth/portal.guard';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { AvailabilityService } from './availability.service';

type AnyPrincipal = StaffPrincipal | { type: 'patient'; userId: string };

/**
 * Availability (docs/06-api-design.md): GET /doctors/{id}/availability?date=&branch=
 * Access: staff (branch-scoped) + patient (self). Booking/lists join here (Tasks 7-9).
 */
@Controller('doctors')
@UseGuards(PortalJwtGuard)
export class AppointmentsController {
  constructor(private readonly availability: AvailabilityService) {}

  @Get(':doctorUserId/availability')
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
