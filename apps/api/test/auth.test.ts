import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

const TEST_PHONE = '+201110001111';
const TEST_PASSWORD = 'Test-Only-Password-123!';

describe('staff auth (Phase 0)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    const passwordHash = await argon2.hash(TEST_PASSWORD);
    await prisma.branch.create({ data: { id: 'test-branch', name: 'Test Branch' } });
    await prisma.user.create({
      data: {
        id: 'test-user',
        fullName: 'Test Staff',
        phone: TEST_PHONE,
        passwordHash,
        role: StaffRole.BRANCH_ADMIN,
      },
    });
    await prisma.staffAssignment.create({
      data: { userId: 'test-user', branchId: 'test-branch' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const login = (body: Record<string, unknown>) =>
    Request(app.getHttpServer()).post('/api/v1/auth/staff/login').send(body);

  it('login: valid credentials return access+refresh tokens, role, and branch scope', async () => {
    const res = await login({ phone: TEST_PHONE, password: TEST_PASSWORD });
    expect(res.status).toBe(201);
    expect(res.body.accessToken).toBeTypeOf('string');
    expect(res.body.refreshToken).toBeTypeOf('string');
    expect(res.body.user).toMatchObject({
      id: 'test-user',
      role: 'BRANCH_ADMIN',
      branchIds: ['test-branch'],
    });
  });

  it('login: wrong password -> 401 unauthorized (same code as unknown phone: no user enumeration)', async () => {
    const bad = await login({ phone: TEST_PHONE, password: 'wrong-password' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('unauthorized');

    const unknown = await login({ phone: '+201999888777', password: 'whatever' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('unauthorized');
  });

  it('login: inactive user is rejected', async () => {
    const hash = await argon2.hash('x'.repeat(12));
    await prisma.user.create({
      data: {
        id: 'test-inactive',
        fullName: 'Inactive',
        phone: '+201110002222',
        passwordHash: hash,
        role: StaffRole.DOCTOR,
        active: false,
      },
    });
    const res = await login({ phone: '+201110002222', password: 'x'.repeat(12) });
    expect(res.status).toBe(401);
  });

  it('login: rate limit -> 6th attempt within a minute is 429', async () => {
    const hash = await argon2.hash('rl'.repeat(6));
    await prisma.user.create({
      data: {
        id: 'test-rl',
        fullName: 'Rate',
        phone: '+201110003333',
        passwordHash: hash,
        role: StaffRole.RECEPTIONIST,
      },
    });
    for (let i = 0; i < 5; i++) {
      const res = await login({ phone: '+201110003333', password: 'wrong' + 'pw' + i });
      expect(res.status).toBe(401);
    }
    const blocked = await login({ phone: '+201110003333', password: 'wrong' + 'pw6' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('rate_limited');
  });

  it('me: access token is required and typed (staff)', async () => {
    const { accessToken } = (await login({ phone: TEST_PHONE, password: TEST_PASSWORD })).body;

    const noToken = Request(app.getHttpServer()).get('/api/v1/auth/staff/me');
    expect((await noToken).status).toBe(401);

    const ok = Request(app.getHttpServer())
      .get('/api/v1/auth/staff/me')
      .set('Authorization', `Bearer ${accessToken}`);
    const res = await ok;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'test-user', role: 'BRANCH_ADMIN', type: 'staff' });
  });

  it('refresh: rotation issues a new pair and invalidates the old token', async () => {
    const { refreshToken } = (await login({ phone: TEST_PHONE, password: TEST_PASSWORD })).body;

    const rotated = Request(app.getHttpServer())
      .post('/api/v1/auth/staff/refresh')
      .send({ refreshToken });
    const res = await rotated;
    expect(res.status).toBe(201);
    expect(res.body.refreshToken).not.toBe(refreshToken);
    expect(res.body.accessToken).toBeTypeOf('string');

    // The old token must now be rejected (single-use).
    const reuse = Request(app.getHttpServer())
      .post('/api/v1/auth/staff/refresh')
      .send({ refreshToken });
    expect((await reuse).status).toBe(401);
  });

  it('refresh: reuse of a revoked token revokes the whole family (theft detection)', async () => {
    const { refreshToken: t1 } = (await login({ phone: TEST_PHONE, password: TEST_PASSWORD })).body;
    const { refreshToken: t2 } = (
      await Request(app.getHttpServer())
        .post('/api/v1/auth/staff/refresh')
        .send({ refreshToken: t1 })
    ).body;

    // Attacker replays t1 (already replaced) -> 401 and the family is revoked...
    const replay = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/refresh')
      .send({ refreshToken: t1 });
    expect(replay.status).toBe(401);

    // ...so the legitimate latest token t2 is also dead.
    const legit = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/refresh')
      .send({ refreshToken: t2 });
    expect(legit.status).toBe(401);
  });

  it('totp: admin enables, then login requires a valid code', async () => {
    const { accessToken } = (await login({ phone: TEST_PHONE, password: TEST_PASSWORD })).body;
    const authed = (method: 'post' | 'get', url: string) =>
      Request(app.getHttpServer())[method](url).set('Authorization', `Bearer ${accessToken}`);

    const enable = await authed('post', '/api/v1/auth/staff/totp/enable');
    expect(enable.status).toBe(201);
    const { secret, otpauthUrl } = enable.body;
    expect(secret).toBeTypeOf('string');
    expect(otpauthUrl).toContain('otpauth://');

    // Not yet enabled: login still works without a code (setup abandoned => no lockout).
    const notYet = await login({ phone: TEST_PHONE, password: TEST_PASSWORD });
    expect(notYet.status).toBe(201);

    // Confirm with a code -> TOTP becomes mandatory.
    const { authenticator } = await import('otplib');
    const confirm = await authed('post', '/api/v1/auth/staff/totp/verify').send({
      code: authenticator.generate(secret),
    });
    expect(confirm.status).toBe(204);

    // Without a code: totp_required
    const noCode = await login({ phone: TEST_PHONE, password: TEST_PASSWORD });
    expect(noCode.status).toBe(401);
    expect(noCode.body.error.code).toBe('totp_required');

    // Wrong code rejected
    const wrong = await login({ phone: TEST_PHONE, password: TEST_PASSWORD, totpCode: '000000' });
    expect(wrong.status).toBe(401);

    // Correct code accepted
    const ok = await login({
      phone: TEST_PHONE,
      password: TEST_PASSWORD,
      totpCode: authenticator.generate(secret),
    });
    expect(ok.status).toBe(201);
  });
});
