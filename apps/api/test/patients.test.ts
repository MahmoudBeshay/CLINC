import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Patients CRUD (docs/01-prd.md F1, docs/06-api-design.md):
 * create w/ duplicate warnings, search, access-AUDITED read, branch scoping
 * (patients are global — scoping via creator branch + appointments), deactivation.
 */
const PASSWORD = 'Patient-Crud-Pass-1!';

describe('patients CRUD (staff side)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    await prisma.user.create({
      data: { id, fullName: id, phone: `+2014${id.slice(-6)}`, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone: `+2014${id.slice(-6)}`, password: PASSWORD });
    expect(res.status).toBe(201);
    tokens[id] = res.body.accessToken;
  };
  const auth = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'pat-branch-a', name: 'PA' } });
    await prisma.branch.create({ data: { id: 'pat-branch-b', name: 'PB' } });
    await staff('pc-super-admin', StaffRole.SUPER_ADMIN);
    await staff('pc-branch-admin-a', StaffRole.BRANCH_ADMIN, 'pat-branch-a');
    await staff('pc-branch-admin-b', StaffRole.BRANCH_ADMIN, 'pat-branch-b');
    await staff('pc-recept-a', StaffRole.RECEPTIONIST, 'pat-branch-a');
    await staff('pc-doctor-a', StaffRole.DOCTOR, 'pat-branch-a');
  });

  afterAll(async () => {
    await app.close();
  });

  const createPatient = (who: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer()).post('/api/v1/patients').set(auth(who)).send(body);

  it('receptionist can create a patient; same name+DOB (different phone) creates a duplicate warning', async () => {
    const base = {
      fullNameAr: 'أحمد محمد',
      mobile: '+201511111111',
      dob: '1990-05-01',
      gender: 'male',
      bloodType: 'B+',
    };
    const first = await createPatient('pc-recept-a', base);
    expect(first.status).toBe(201);
    expect(first.body.data.patient.mobile).toBe('+201511111111');
    expect(first.body.data.duplicates.phone).toEqual([]);

    const second = await createPatient('pc-recept-a', {
      ...base,
      mobile: '+201522222222',
      fullNameEn: 'Ahmed Mohamed',
    });
    expect(second.status).toBe(201);
    expect(second.body.data.duplicates.nameDob).toHaveLength(1);
    expect(second.body.data.duplicates.nameDob[0].id).toBe(first.body.data.patient.id);
  });

  it('exact mobile match on create is 409 patient_phone_taken', async () => {
    const res = await createPatient('pc-recept-a', {
      fullNameAr: 'أحمد محمد',
      mobile: '+201511111111',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('patient_phone_taken');
  });

  it('search finds by phone fragment and by Arabic name', async () => {
    const byPhone = await Request(app.getHttpServer())
      .get('/api/v1/patients?search=22222222')
      .set(auth('pc-recept-a'));
    expect(byPhone.status).toBe(200);
    expect(byPhone.body.data.map((p: { mobile: string }) => p.mobile)).toContain('+201522222222');

    const byName = await Request(app.getHttpServer())
      .get(`/api/v1/patients?search=${encodeURIComponent('أحمد')}`)
      .set(auth('pc-recept-a'));
    expect(byName.status).toBe(200);
    expect(byName.body.data.length).toBeGreaterThanOrEqual(2);
  });

  it('a deactivated patient is hidden from search', async () => {
    const created = await createPatient('pc-recept-a', { fullNameAr: 'مختار إخفاء', mobile: '+201533333333' });
    const id = created.body.data.patient.id;
    const patch = await Request(app.getHttpServer())
      .patch(`/api/v1/patients/${id}`)
      .set(auth('pc-recept-a'))
      .send({ active: false });
    expect(patch.status).toBe(200);

    const res = await Request(app.getHttpServer())
      .get('/api/v1/patients?search=33333333')
      .set(auth('pc-recept-a'));
    expect(res.status).toBe(200);
    expect(res.body.data.find((p: { id: string }) => p.id === id)).toBeUndefined();
  });

  it('branch B staff get 404 on a branch-A-created patient with no appointments (global patients, scoped access)', async () => {
    const created = await createPatient('pc-branch-admin-a', {
      fullNameAr: 'خاص بالفروع',
      mobile: '+201544444444',
    });
    const id = created.body.data.patient.id;
    const res = await Request(app.getHttpServer())
      .get(`/api/v1/patients/${id}`)
      .set(auth('pc-branch-admin-b'));
    expect(res.status).toBe(404);
  });

  it('GET /patients/{id} writes a patient_view audit row', async () => {
    const created = await createPatient('pc-branch-admin-a', { fullNameAr: 'مريض تدقيق', mobile: '+201555555555' });
    const id = created.body.data.patient.id;
    const res = await Request(app.getHttpServer()).get(`/api/v1/patients/${id}`).set(auth('pc-recept-a'));
    expect(res.status).toBe(200);

    const rows = await prisma.auditLog.findMany({ where: { action: 'patient_view', entityId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe('pc-recept-a');
  });

  it('PATCH updates the patient and writes a patient_update audit row with before/after', async () => {
    const created = await createPatient('pc-recept-a', { fullNameAr: 'قابل للتحديث', mobile: '+201566666666', bloodType: 'O-' });
    const id = created.body.data.patient.id;
    const res = await Request(app.getHttpServer())
      .patch(`/api/v1/patients/${id}`)
      .set(auth('pc-recept-a'))
      .send({ bloodType: 'AB+' });
    expect(res.status).toBe(200);
    expect(res.body.data.bloodType).toBe('AB+');

    const row = (
      await prisma.auditLog.findMany({ where: { action: 'patient_update', entityId: id } })
    )[0];
    expect(row).toBeTruthy();
    expect(row.before).toMatchObject({ bloodType: 'O-' });
    expect(row.after).toMatchObject({ bloodType: 'AB+' });
  });

  it('doctor may GET but not PATCH; ?branch= outside the caller scope is 403', async () => {
    const created = await createPatient('pc-recept-a', { fullNameAr: 'صلاحية طبيب', mobile: '+201577777777' });
    const id = created.body.data.patient.id;

    const get = await Request(app.getHttpServer()).get(`/api/v1/patients/${id}`).set(auth('pc-doctor-a'));
    expect(get.status).toBe(200);
    const patch = await Request(app.getHttpServer())
      .patch(`/api/v1/patients/${id}`)
      .set(auth('pc-doctor-a'))
      .send({ notes: 'x' });
    expect(patch.status).toBe(403);

    const cross = await Request(app.getHttpServer())
      .get('/api/v1/patients?branch=pat-branch-b')
      .set(auth('pc-branch-admin-a'));
    expect(cross.status).toBe(403);
  });
});
