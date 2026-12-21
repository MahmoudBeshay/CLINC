import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

const PASSWORD = 'Rbac-Test-Password-1!';

describe('RBAC + branch scoping (Phase 0)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};

  const createUser = async (id: string, role: StaffRole, branchId?: string) => {
    const passwordHash = await argon2.hash(PASSWORD);
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2012${id.slice(-6)}`, passwordHash, role },
    });
    if (branchId) {
      await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    }
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2012${id.slice(-6)}`, password: PASSWORD });
    expect(res.status).toBe(201);
    tokens[id] = res.body.accessToken;
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    await prisma.branch.create({ data: { id: 'branch-a', name: 'Branch A' } });
    await prisma.branch.create({ data: { id: 'branch-b', name: 'Branch B' } });

    await createUser('ra-super-admin', StaffRole.SUPER_ADMIN);
    await createUser('ra-branch-admin-a', StaffRole.BRANCH_ADMIN, 'branch-a');
    await createUser('ra-branch-admin-b', StaffRole.BRANCH_ADMIN, 'branch-b');
    await createUser('ra-doctor-01', StaffRole.DOCTOR, 'branch-a');
    await createUser('ra-recept-01', StaffRole.RECEPTIONIST, 'branch-a');
  });

  afterAll(async () => {
    await app.close();
  });

  const getBranches = (who: string) =>
    Request(app.getHttpServer()).get('/api/v1/admin/branches').set('Authorization', `Bearer ${tokens[who]}`);

  // docs/02-roles-permissions.md: "Manage branches" = super_admin only;
  // branch admins may LIST their own branch (view reports/B rows rely on it).
  it('role sweep: only super_admin and branch_admin may list branches; others get 403', async () => {
    expect((await getBranches('ra-super-admin')).status).toBe(200);
    expect((await getBranches('ra-branch-admin-a')).status).toBe(200);

    for (const who of ['ra-doctor-01', 'ra-recept-01']) {
      const res = await getBranches(who);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('auth required: no token -> 401, bad token -> 401', async () => {
    expect((await Request(app.getHttpServer()).get('/api/v1/admin/branches')).status).toBe(401);
    const bad = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches')
      .set('Authorization', 'Bearer not-a-jwt');
    expect(bad.status).toBe(401);
  });

  it('branch scoping: branch admin sees only their own branch; super admin sees all', async () => {
    const a = await getBranches('ra-branch-admin-a');
    expect(a.status).toBe(200);
    expect(a.body.data.map((b: { id: string }) => b.id)).toEqual(['branch-a']);

    const superRes = await getBranches('ra-super-admin');
    // Superset check: other suites share cms_test and may add branches (e.g. auth's test-branch).
    const superIds = superRes.body.data.map((b: { id: string }) => b.id);
    expect(superIds).toContain('branch-a');
    expect(superIds).toContain('branch-b');
  });

  it('cross-branch isolation: branch A admin gets 403 on branch B detail', async () => {
    const denied = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches/branch-b')
      .set('Authorization', `Bearer ${tokens['ra-branch-admin-a']}`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('forbidden');

    const ok = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches/branch-b')
      .set('Authorization', `Bearer ${tokens['ra-super-admin']}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.id).toBe('branch-b');
  });

  it('unknown branch id -> 404 (not 500, no information leak)', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/admin/branches/does-not-exist')
      .set('Authorization', `Bearer ${tokens['ra-super-admin']}`);
    expect(res.status).toBe(404);
  });
});
