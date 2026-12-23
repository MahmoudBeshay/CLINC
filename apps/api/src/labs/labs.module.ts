import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { RbacModule } from '../rbac/rbac.module';
import { LabsController, LabsOrdersController } from './labs.controller';
import { LabsService } from './labs.service';

/** Lab catalog (Phase 2, Task 6): SA/BA CRUD + active-only search reads. */
@Module({
  imports: [RbacModule, AuditModule],
  controllers: [LabsController, LabsOrdersController],
  providers: [LabsService],
  exports: [LabsService],
})
export class LabsModule {}
