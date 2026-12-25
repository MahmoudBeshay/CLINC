import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RbacModule } from '../rbac/rbac.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/**
 * Reports (Phase 3, Task 7): revenue / by-doctor / unpaid / lab + CSV.
 * SA/BA only; per-role branch scoping (R10) lives in ReportsService.
 */
@Module({
  imports: [PrismaModule, RbacModule],
  controllers: [ReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
