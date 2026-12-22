import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Lab catalog CRUD (Phase 2, Task 6; docs/01-prd.md F6, 02-roles-permissions):
 * - GET /lab-tests?search= — active only, search on nameAr/nameEn — SA/BA/DOC.
 * - POST /lab-tests + PATCH /lab-tests/{id} — SA/BA only (REC/DOC 403).
 *   Deactivation via active:false only — no delete endpoint exists.
 * - price is numeric(10,2) in the DB and serialized as a STRING in every DTO.
 * - lab_test has no branchId: the catalog is clinic-wide, so no branch scoping.
 */
const PASSWORD = 'Labs-Test-Pass-1!';
const U = {
  sa: 'lb-user-sa',
  ba: 'lb-user-ba',
  doc: 'lb-user-doc',
  rec: 'lb-user-rec',
};

describe('lab catalog CRUD', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 710_000;

  const staff = async (id: string, role: StaffRole) => {
    const phone = `+2018${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const postTest = (token: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .post('/api/v1/lab-tests')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const patchTest = (token: string, id: string, body: Record<string, unknown>) =>
    Request(app.getHttpServer())
      .patch(`/api/v1/lab-tests/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const list = (token: string, search?: string) => {
    const url = search ? `/api/v1/lab-tests?search=${encodeURIComponent(search)}` : '/api/v1/lab-tests';
    return Request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token}`);
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.ba, StaffRole.BRANCH_ADMIN);
    await staff(U.doc, StaffRole.DOCTOR);
    await staff(U.rec, StaffRole.RECEPTIONIST);
  });

  afterAll(async () => {
    await app.close();
  });

  it('SA creates a lab test (200, price serialized as string "12.50")', async () => {
    const res = await postTest(tokens[U.sa], {
      nameAr: 'فوسفات القلوي',
      nameEn: 'lb-alk-phos',
      price: 12.5,
      resultType: 'NUMERIC',
      unit: 'U/L',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.nameEn).toBe('lb-alk-phos');
    expect(res.body.data.nameAr).toBe('فوسفات القلوي');
    expect(res.body.data.price).toBe('12.50');
    expect(typeof res.body.data.price).toBe('string');
    expect(res.body.data.resultType).toBe('NUMERIC');
    expect(res.body.data.unit).toBe('U/L');
    expect(res.body.data.active).toBe(true);
  });

  it('BA creates a lab test (200)', async () => {
    const res = await postTest(tokens[U.ba], {
      nameAr: 'الكوليسترول الكلي',
      nameEn: 'lb-total-chol',
      price: 200,
      resultType: 'NUMERIC',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.nameEn).toBe('lb-total-chol');
    expect(res.body.data.price).toBe('200.00');
    expect(res.body.data.unit).toBeNull();
  });

  it('SA and BA patch a lab test (200/200)', async () => {
    const res = await postTest(tokens[U.ba], {
      nameAr: 'الحديد',
      nameEn: 'lb-iron',
      price: 150,
      resultType: 'NUMERIC',
    });
    expect(res.status).toBe(200);
    const id: string = res.body.data.id;

    const byBa = await patchTest(tokens[U.ba], id, { price: 175.25, unit: 'µg/dL' });
    expect(byBa.status).toBe(200);
    expect(byBa.body.data.price).toBe('175.25');
    expect(byBa.body.data.unit).toBe('µg/dL');

    const bySa = await patchTest(tokens[U.sa], id, { nameAr: 'الحديد في الدم' });
    expect(bySa.status).toBe(200);
    expect(bySa.body.data.nameAr).toBe('الحديد في الدم');
    // untouched fields are preserved
    expect(bySa.body.data.price).toBe('175.25');
    expect(bySa.body.data.unit).toBe('µg/dL');
  });

  it('REC and DOC cannot create (403)', async () => {
    for (const role of [U.rec, U.doc]) {
      const res = await postTest(tokens[role], {
        nameAr: 'ممنوع',
        nameEn: 'lb-forbidden',
        price: 1,
        resultType: 'NUMERIC',
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('REC and DOC cannot patch (403)', async () => {
    const created = await postTest(tokens[U.sa], {
      nameAr: 'الغدة',
      nameEn: 'lb-thyroid',
      price: 300,
      resultType: 'TEXT',
    });
    expect(created.status).toBe(200);
    const id: string = created.body.data.id;

    for (const role of [U.rec, U.doc]) {
      const res = await patchTest(tokens[role], id, { price: 1 });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('DOC can list tests (200)', async () => {
    const res = await list(tokens[U.doc]);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.some((t: { nameEn: string }) => t.nameEn === 'lb-alk-phos')).toBe(true);
  });

  it('search matches an Arabic substring of nameAr', async () => {
    const res = await list(tokens[U.doc], 'الكوليسترول');
    expect(res.status).toBe(200);
    const names = res.body.data.map((t: { nameEn: string }) => t.nameEn);
    expect(names).toContain('lb-total-chol');
    expect(names).not.toContain('lb-alk-phos');
  });

  it('deactivated tests (active:false) are excluded from GET results', async () => {
    const created = await postTest(tokens[U.ba], {
      nameAr: 'سكر عشوائي',
      nameEn: 'lb-rbs',
      price: 40,
      resultType: 'NUMERIC',
    });
    expect(created.status).toBe(200);
    const id: string = created.body.data.id;
    expect((await list(tokens[U.sa], 'lb-rbs')).body.data).toHaveLength(1);

    const deact = await patchTest(tokens[U.ba], id, { active: false });
    expect(deact.status).toBe(200);
    expect(deact.body.data.active).toBe(false);

    const after = await list(tokens[U.sa], 'lb-rbs');
    expect(after.body.data).toHaveLength(0);
    // the row still exists (deactivation, not delete)
    expect(await prisma.labTest.findUnique({ where: { id } })).toBeTruthy();
  });
});
