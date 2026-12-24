import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { BillingModule } from '../billing/billing.module';
import { RbacModule } from '../rbac/rbac.module';
import { VisitsController } from './visits.controller';
import { VisitsService } from './visits.service';

/**
 * Clinical visits (Phase 2, Task 2): walk-in entry point + clinical read.
 * Check-in opens visits inside AppointmentsService.changeStatus.
 */
@Module({
  imports: [RbacModule, AuditModule, BillingModule],
  controllers: [VisitsController],
  providers: [VisitsService],
  exports: [VisitsService],
})
export class VisitsModule {}
