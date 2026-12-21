import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * Public clinic catalog for the patient booking flow (docs/03-workflows.md W3:
 * "PAT picks branch -> doctor -> date"). Branch names/addresses and doctor
 * names/specialties are public clinic information — no PHI, no auth required.
 */
describe('public catalog (branches + doctors for patient booking)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: 'cat-a', name: 'Branch Cat A', address: 'Cairo' } });
    await prisma.user.create({ data: { id: 'cat-doc-user', fullName: 'د. كتالوج', phone: '+202100000099' } });
    await prisma.doctor.create({ data: { id: 'cat-doc', userId: 'cat-doc-user', specialty: 'internal' } });
    await prisma.doctorBranch.create({ data: { doctorId: 'cat-doc', branchId: 'cat-a', consultationFee: 300 } });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /branches lists active branches (public, no PHI)', async () => {
    const res = await Request(app.getHttpServer()).get('/api/v1/branches');
    expect(res.status).toBe(200);
    const names = res.body.data.map((b: { name: string }) => b.name);
    expect(names).toContain('Branch Cat A');
    // No internal fields leak.
    expect(JSON.stringify(res.body)).not.toContain('taxRate');
  });

  it('GET /doctors?branch= lists doctors scheduled at that branch', async () => {
    const res = await Request(app.getHttpServer()).get('/api/v1/doctors?branch=cat-a');
    expect(res.status).toBe(200);
    const names = res.body.data.map((d: { fullName: string }) => d.fullName);
    expect(names).toContain('د. كتالوج');
  });

  it('GET /doctors for a branch with no doctors returns an empty list', async () => {
    await prisma.branch.create({ data: { id: 'cat-empty', name: 'Empty' } });
    const res = await Request(app.getHttpServer()).get('/api/v1/doctors?branch=cat-empty');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});
