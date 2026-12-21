import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { SlotsService } from '../slots/slots.service';
import { AppointmentsController } from './appointments.controller';
import { AvailabilityService } from './availability.service';

@Module({
  imports: [RbacModule],
  controllers: [AppointmentsController],
  providers: [AvailabilityService, SlotsService],
  exports: [AvailabilityService],
})
export class AppointmentsModule {}
