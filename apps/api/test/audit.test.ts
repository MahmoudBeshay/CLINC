import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

const PASSWORD = 'Audit-Test-Password-1!';

describe('audit log (Phase 0)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};

  const login = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2013${id.slice(-6)}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    expect(res.status).toBe(201);
    tokens[id] = res.body.accessToken;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'aud-branch-a', name: 'Aud A' } });
    await prisma.branch.create({ data: { id: 'aud-branch-b', name: 'Aud B' } });
    await login('aud-super', StaffRole.SUPER_ADMIN);
    await login('aud-admin-a', StaffRole.BRANCH_ADMIN, 'aud-branch-a');
    await login('aud-recept', StaffRole.RECEPTIONIST, 'aud-branch-a');
  });

  afterAll(async () => {
    await app.close();
  });

  const getAudit = (who: string, query = '') =>
    Request(app.getHttpServer())
      .get(`/api/v1/admin/audit-log${query}`)
      .set('Authorization', `Bearer ${tokens[who]}`);

  it('logins are audited: success and failure rows exist for the test users', async () => {
    await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2013${'aud-super'.slice(-6)}`, password: 'wrong-password' });

    const res = await getAudit('aud-super', '?action=auth.login.success&limit=50');
    expect(res.status).toBe(200);
    const ids = res.body.data.map((r: { actorId: string }) => r.actorId);
    expect(ids).toContain('aud-super');

    const failed = await getAudit('aud-super', '?action=auth.login.failed&limit=50');
    // Failed logins have no authenticated actor -> actorId null, still recorded.
    expect(failed.body.data.length).toBeGreaterThan(0);
  });

  it('branch scoping: branch admin sees only own-branch events; super admin sees all', async () => {
    // A login by admin-a is branch-scoped via their assignment (actor branch).
    const adminA = await getAudit('aud-admin-a', '?limit=100');
    expect(adminA.status).toBe(200);
    for (const row of adminA.body.data) {
      expect(row.branchId === null || row.branchId === 'aud-branch-a').toBe(true);
    }

    const superRes = await getAudit('aud-super', '?limit=100');
    const allBranchIds = new Set(superRes.body.data.map((r: { branchId: string | null }) => r.branchId));
    expect(allBranchIds.has('aud-branch-a')).toBe(true);
  });

  it('role sweep: only super_admin/branch_admin may read the audit log; receptionist gets 403', async () => {
    const res = await getAudit('aud-recept');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('append-only at the database level: UPDATE and DELETE on audit_log are rejected', async () => {
    const row = await prisma.auditLog.findFirst({ orderBy: { createdAt: 'desc' } });
    expect(row).not.toBeNull();

    await expect(prisma.auditLog.update({ where: { id: row!.id }, data: { action: 'tampered' } })).rejects.toThrow();
    await expect(prisma.auditLog.delete({ where: { id: row!.id } })).rejects.toThrow();

    // Row is intact.
    const after = await prisma.auditLog.findUnique({ where: { id: row!.id } });
    expect(after?.action).toBe(row!.action);
  });

  it('append-only at the database level: GRANT UPDATE/DELETE were never given to the app role', async () => {
    const res = await prisma.$queryRawUnsafe<{ granted: boolean }[]>(
      `SELECT privilege_type IN ('UPDATE', 'DELETE') AS granted
         FROM information_schema.role_table_grants
        WHERE table_name = 'audit_log' AND grantee = current_user
          AND privilege_type IN ('UPDATE', 'DELETE')`,
    );
    expect(res.filter((r) => r.granted)).toHaveLength(0);
  });
});
