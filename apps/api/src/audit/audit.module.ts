import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/**
 * Append-only audit log writer. The DB role (cms_app) has INSERT/SELECT only on
 * audit_log — the append-only guarantee is enforced at the database level
 * (prisma/lockdown.mjs), not just here.
 */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
