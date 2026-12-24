import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RbacModule } from '../rbac/rbac.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';

/**
 * Billing (Phase 3, Task 5): invoice CRUD. Exports BillingService — Task 6's
 * VisitsModule will import it for the auto-draft invoice on visit complete.
 */
@Module({
  imports: [PrismaModule, RbacModule],
  controllers: [BillingController],
  providers: [BillingService],
  exports: [BillingService],
})
export class BillingModule {}
