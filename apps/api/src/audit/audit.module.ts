import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { AuditController } from './audit.controller';
import { RbacModule } from '../rbac/rbac.module';

/**
 * Append-only audit log. The DB role has INSERT/SELECT only on audit_log —
 * the append-only guarantee is enforced at the database level
 * (prisma/lockdown.mjs), not just here.
 */
@Global()
@Module({
  imports: [RbacModule],
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
