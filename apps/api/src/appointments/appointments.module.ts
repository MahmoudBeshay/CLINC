import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { RbacModule } from '../rbac/rbac.module';
import { SlotsService } from '../slots/slots.service';
import { AppointmentsController } from './appointments.controller';
import { AvailabilityService } from './availability.service';
import { AppointmentsService } from './appointments.service';

@Module({
  imports: [RbacModule, AuditModule],
  controllers: [AppointmentsController],
  providers: [AvailabilityService, AppointmentsService, SlotsService],
  exports: [AvailabilityService, AppointmentsService],
})
export class AppointmentsModule {}
