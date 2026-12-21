import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditEntry {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  branchId?: string | null;
  ip?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Fire-and-forget append. Audit failure must not break the user-facing request,
   * but it must be loud: we rethrow in test/production is a later hardening — for
   * Phase 0 we log-and-continue so a missing table never takes the app down.
   */
  async append(entry: AuditEntry): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: entry.actorId ?? null,
          actorRole: entry.actorRole ?? null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId ?? null,
          branchId: entry.branchId ?? null,
          ip: entry.ip ?? null,
          before: entry.before ?? undefined,
          after: entry.after ?? undefined,
        },
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('AUDIT_APPEND_FAILED', err);
    }
  }
}
