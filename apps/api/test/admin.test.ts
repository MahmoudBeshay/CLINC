import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

const PASSWORD = 'Admin-Test-Password-1!';
const BRANCH_A = randomUUID();
const BRANCH_B = randomUUID();
let phoneSeq = 0;
const nextPhone = () => `+2014000${String(1000 + phoneSeq++)}`;

describe('admin CRUD (Phase 0)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};

  const login = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2015${id.slice(-6)}`;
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

  const authed = (who: string) => (method: 'get' | 'post' | 'patch', url: string) =>
    Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${tokens[who]}`);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BRANCH_A, name: 'Ad A' } });
    await prisma.branch.create({ data: { id: BRANCH_B, name: 'Ad B' } });
    await login('ad-super', StaffRole.SUPER_ADMIN);
    await login('ad-admin-a', StaffRole.BRANCH_ADMIN, BRANCH_A);
    await login('ad-admin-b', StaffRole.BRANCH_ADMIN, BRANCH_B);
    await login('ad-doctor', StaffRole.DOCTOR, BRANCH_A);
    // Give the harness doctor a real profile + membership (as POST /admin/doctors would).
    const adDoctorUser = await prisma.user.findUnique({ where: { id: 'ad-doctor' } });
    const adDoctorProfile = await prisma.doctor.create({ data: { userId: adDoctorUser!.id } });
    await prisma.doctorBranch.create({
      data: { doctorId: adDoctorProfile.id, branchId: BRANCH_A, consultationFee: 0 },
    });
    await login('ad-recept', StaffRole.RECEPTIONIST, BRANCH_A);
  });

  afterAll(async () => {
    await app.close();
  });

  // ---------- branches ----------

  it('POST /admin/branches: super admin only; creates an active branch', async () => {
    const ok = await authed('ad-super')('post', '/api/v1/admin/branches').send({
      name: 'Branch C',
      address: 'Cairo',
      taxRate: 14,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.data.id).toBeTypeOf('string');
    expect(ok.body.data.active).toBe(true);

    for (const who of ['ad-admin-a', 'ad-doctor', 'ad-recept']) {
      const denied = await authed(who)('post', '/api/v1/admin/branches').send({ name: 'Nope' });
      expect(denied.status).toBe(403);
    }
  });

  it('POST /admin/branches: validates input (name required, taxRate range)', async () => {
    const noName = await authed('ad-super')('post', '/api/v1/admin/branches').send({});
    expect(noName.status).toBe(400);
    const badTax = await authed('ad-super')('post', '/api/v1/admin/branches').send({
      name: 'Bad Tax',
      taxRate: 99,
    });
    expect(badTax.status).toBe(400);
  });

  it('PATCH /admin/branches/:id: super admin edits; branch admin 403', async () => {
    const created = await authed('ad-super')('post', '/api/v1/admin/branches').send({ name: 'Patch Me' });
    const id = created.body.data.id;

    const ok = await authed('ad-super')('patch', `/api/v1/admin/branches/${id}`).send({ name: 'Patched' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.name).toBe('Patched');

    const denied = await authed('ad-admin-a')('patch', `/api/v1/admin/branches/${id}`).send({ name: 'x' });
    expect(denied.status).toBe(403);
  });

  // ---------- staff ----------

  it('POST /admin/staff: super admin creates staff in any branch; branch admin only own branch + non-admin roles', async () => {
    const ok = await authed('ad-super')('post', '/api/v1/admin/staff').send({
      fullName: 'New Recept',
      phone: nextPhone(),
      password: 'Staff-Password-123!',
      role: 'RECEPTIONIST',
      branchIds: [BRANCH_B],
    });
    expect(ok.status).toBe(201);

    // Branch admin can add a receptionist to their own branch.
    const own = await authed('ad-admin-a')('post', '/api/v1/admin/staff').send({
      fullName: 'Own Recept',
      phone: nextPhone(),
      password: 'Staff-Password-123!',
      role: 'RECEPTIONIST',
      branchIds: [BRANCH_A],
    });
    expect(own.status).toBe(201);

    // Branch admin cannot assign staff to branch B.
    const crossBranch = await authed('ad-admin-a')('post', '/api/v1/admin/staff').send({
      fullName: 'Cross',
      phone: nextPhone(),
      password: 'Staff-Password-123!',
      role: 'RECEPTIONIST',
      branchIds: [BRANCH_B],
    });
    expect(crossBranch.status).toBe(403);

    // Branch admin cannot create another admin (privilege escalation).
    const escalation = await authed('ad-admin-a')('post', '/api/v1/admin/staff').send({
      fullName: 'Fake Admin',
      phone: nextPhone(),
      password: 'Staff-Password-123!',
      role: 'BRANCH_ADMIN',
      branchIds: [BRANCH_A],
    });
    expect(escalation.status).toBe(403);
  });

  it('GET /admin/staff: branch-scoped list; super admin sees all', async () => {
    const all = await authed('ad-super')('get', '/api/v1/admin/staff');
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBeGreaterThanOrEqual(5);

    const scoped = await authed('ad-admin-a')('get', '/api/v1/admin/staff');
    expect(scoped.status).toBe(200);
    for (const s of scoped.body.data) {
      expect(s.branchIds.some((b: string) => b === BRANCH_A)).toBe(true);
    }

    // Doctor/receptionist: no staff management.
    for (const who of ['ad-doctor', 'ad-recept']) {
      expect((await authed(who)('get', '/api/v1/admin/staff')).status).toBe(403);
    }
  });

  it('PATCH /admin/staff/:id: deactivation (no hard delete); admins protected from branch admins', async () => {
    const created = await authed('ad-super')('post', '/api/v1/admin/staff').send({
      fullName: 'To Deactivate',
      phone: nextPhone(),
      password: 'Staff-Password-123!',
      role: 'RECEPTIONIST',
      branchIds: [BRANCH_A],
    });
    const id = created.body.data.id;

    const deactivated = await authed('ad-admin-a')('patch', `/api/v1/admin/staff/${id}`).send({ active: false });
    expect(deactivated.status).toBe(200);
    const row = await prisma.user.findUnique({ where: { id } });
    expect(row?.active).toBe(false); // still exists: no hard delete

    // Branch admin cannot deactivate a super admin.
    const protectedTarget = await authed('ad-admin-a')('patch', `/api/v1/admin/staff/ad-super`).send({ active: false });
    expect(protectedTarget.status).toBe(403);
  });

  // ---------- doctors ----------

  const newDoctor = (overrides: Record<string, unknown> = {}) => ({
    fullName: 'Dr New',
    phone: nextPhone(),
    password: 'Staff-Password-123!',
    specialty: 'Internal Medicine',
    slotMinutes: 15,
    branchIds: [BRANCH_A],
    ...overrides,
  });

  it('POST /admin/doctors: creates user + doctor profile + branch assignment', async () => {
    const ok = await authed('ad-admin-a')('post', '/api/v1/admin/doctors').send(newDoctor());
    expect(ok.status).toBe(201);
    expect(ok.body.data.id).toBeTypeOf('string');
    expect(ok.body.data.slotMinutes).toBe(15);

    const dbUser = await prisma.user.findUnique({ where: { id: ok.body.data.id } });
    expect(dbUser?.role).toBe('DOCTOR');
    const profile = await prisma.doctor.findFirst({ where: { userId: ok.body.data.id } });
    expect(profile).not.toBeNull();
  });

  it('POST /admin/doctors: branch admin restricted to own branch; receptionist denied', async () => {
    const cross = await authed('ad-admin-a')('post', '/api/v1/admin/doctors').send(newDoctor({ branchIds: [BRANCH_B] }));
    expect(cross.status).toBe(403);

    const denied = await authed('ad-recept')('post', '/api/v1/admin/doctors').send(newDoctor());
    expect(denied.status).toBe(403);
  });

  it('GET /admin/doctors: branch-scoped (doctor visible in their assigned branch)', async () => {
    const created = await authed('ad-super')('post', '/api/v1/admin/doctors').send(newDoctor({ fullName: 'Dr Cross' }));
    // assign to branch B as well via direct DB (multi-branch doctor): both relations
    const dbDoctor = await prisma.doctor.findUnique({ where: { userId: created.body.data.id } });
    await prisma.staffAssignment.create({ data: { userId: created.body.data.id, branchId: BRANCH_B } });
    await prisma.doctorBranch.create({
      data: { doctorId: dbDoctor!.id, branchId: BRANCH_B, consultationFee: 0 },
    });

    const listA = await authed('ad-admin-a')('get', '/api/v1/admin/doctors');
    const listB = await authed('ad-admin-b')('get', '/api/v1/admin/doctors');
    const idsA = listA.body.data.map((d: { id: string }) => d.id);
    const idsB = listB.body.data.map((d: { id: string }) => d.id);
    expect(idsA).toContain(created.body.data.id);
    expect(idsB).toContain(created.body.data.id);
  });

  // ---------- schedules ----------

  it('POST /admin/doctors/:id/schedules: valid upsert; validation of weekday/time; branch scoping', async () => {
    const doctor = await authed('ad-admin-a')('post', '/api/v1/admin/doctors').send(newDoctor());
    const doctorId = doctor.body.data.id;

    const ok = await authed('ad-admin-a')(
      'post',
      `/api/v1/admin/doctors/${doctorId}/schedules`,
    ).send({ branchId: BRANCH_A, weekday: 1, start: '09:00', end: '13:00' });
    expect(ok.status).toBe(201);

    // Doctor can view own schedules.
    const own = await authed('ad-doctor')('get', '/api/v1/admin/doctors/me/schedules');
    expect(own.status).toBe(200);

    const badWeekday = await authed('ad-admin-a')(
      'post',
      `/api/v1/admin/doctors/${doctorId}/schedules`,
    ).send({ branchId: BRANCH_A, weekday: 9, start: '09:00', end: '13:00' });
    expect(badWeekday.status).toBe(400);

    const badTime = await authed('ad-admin-a')(
      'post',
      `/api/v1/admin/doctors/${doctorId}/schedules`,
    ).send({ branchId: BRANCH_A, weekday: 1, start: '25:99', end: '13:00' });
    expect(badTime.status).toBe(400);

    // Branch B admin cannot schedule a branch-A doctor at branch A.
    const cross = await authed('ad-admin-b')(
      'post',
      `/api/v1/admin/doctors/${doctorId}/schedules`,
    ).send({ branchId: BRANCH_A, weekday: 2, start: '09:00', end: '12:00' });
    expect(cross.status).toBe(403);
  });
});
