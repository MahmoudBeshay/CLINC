import { ForbiddenException, Injectable } from '@nestjs/common';
import { StaffRole } from '@prisma/client';

export interface StaffPrincipal {
  type: 'staff';
  userId: string;
  role: StaffRole;
  /** Empty = super admin (unrestricted). Non-empty = exactly these branches. */
  branchIds: string[];
}

/**
 * Branch scoping — the single choke point for branch access (docs/04-architecture.md):
 * every branch-scoped query or access check goes through here, with the caller's
 * scope taken from the session (JWT claims), never from client input.
 */
@Injectable()
export class BranchScopeService {
  /** Super admin is unrestricted. */
  isUnscoped(principal: StaffPrincipal): boolean {
    return principal.role === StaffRole.SUPER_ADMIN;
  }

  /** Branch ids this principal may see (all for super admin). */
  visibleBranchIds(principal: StaffPrincipal): string[] | 'all' {
    return this.isUnscoped(principal) ? 'all' : principal.branchIds;
  }

  /** Throws 403 if the principal may not access the given branch. */
  assertCanAccessBranch(principal: StaffPrincipal, branchId: string): void {
    if (this.isUnscoped(principal)) return;
    if (!principal.branchIds.includes(branchId)) {
      throw new ForbiddenException({ error: { code: 'forbidden', message: 'Not in your branch' } });
    }
  }

  /** Prisma `where` fragment restricting rows to the principal's branches. */
  branchWhere(principal: StaffPrincipal): { branchId: { in: string[] } } | Record<string, never> {
    return this.isUnscoped(principal) ? {} : { branchId: { in: principal.branchIds } };
  }
}
