import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import argon2 from 'argon2';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { StaffRole } from '@prisma/client';
import { MAX_UPLOAD_BYTES } from '@cms/shared';
import { AppModule } from '../src/app.module';
import { setupOpenApi } from '../src/openapi';
import { envSchema } from '../src/config/env';
import { PrismaService } from '../src/prisma/prisma.service';
import { STORAGE } from '../src/storage/storage';
import type { ObjectStorage } from '../src/storage/storage';
import { createTestApp, request as Request } from './helpers/test-app';

/**
 * Chat file upload API (Phase 3, Task 9):
 * - POST /chat/files (multipart, staff SA/BA/REC or patient; DOC 403) ->
 *   201 { data: { fileKey, uploadUrl, expiresIn: 300 } }; key shape
 *   chat/<userId>/<uuid>.<ext>; audit chat.file_uploaded (entityType chat_file)
 * - storage unavailable (test env: STORAGE_DRIVER=none) -> 503
 *   storage_unavailable BEFORE any S3 call
 * - disallowed content type -> 415 upload_type_not_allowed
 * - message attachments: valid key -> 201 with files[0].url = presigned GET
 *   (fake provider); bad key (isChatFileKey false) -> 415;
 *   bytes > MAX_UPLOAD_BYTES -> 413
 * - PHI: the message body never appears in the notification payload
 *   (payload deep-equals { threadId })
 *
 * Two apps boot against the shared cms_test DB: `app` (real STORAGE = none)
 * for the 503 path, and `fakeApp` (overrideProvider(STORAGE)) for the
 * happy paths. JWTs minted on one are valid on the other (same secret).
 */
const BR_A = 'cf-br-a';
const U = { recA: 'cf-usr-rec-a', docA: 'cf-usr-doc-a' };
const P1 = { user: 'cf-usr-p1', id: 'cf-pat-1', phone: '+20109600301', nameAr: 'مريض ملفات' };
const STAFF_PASSWORD = 'ChatFiles-Test-Pass-1!';
const PDF = Buffer.from('%PDF-1.4 chat-file-test');

/** Fake provider (brief pattern): presigns without any network call. */
const fakeStorage: ObjectStorage = {
  available: true,
  presignPut: async (k) => `https://fake/put/${k}`,
  presignGet: async (k) => `https://fake/get/${k}`,
  init: async () => {},
};

async function bootFakeApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(STORAGE)
    .useValue(fakeStorage)
    .compile();
  const app = moduleRef.createNestApplication();
  // Mirror helpers/test-app.ts exactly (prefix, pipe, CORS, public OpenAPI,
  // WsAdapter for the Task 10 chat gateway).
  app.useWebSocketAdapter(new WsAdapter(app));
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  const webUrl = envSchema.parse(process.env).WEB_URL;
  app.enableCors({
    origin: (origin: string | undefined, cb: (e: Error | null, o?: string | boolean) => void) =>
      cb(null, origin === webUrl),
  });
  await setupOpenApi(app);
  await app.init();
  return app;
}

describe('chat file upload API (Phase 3, Task 9)', () => {
  let app: INestApplication;
  let fakeApp: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let thread1 = '';
  let staffKey = '';

  const hadDevOtp = 'DEV_OTP' in process.env;

  beforeAll(async () => {
    if (!hadDevOtp) process.env.DEV_OTP = '123456';
    ({ app, prisma } = await createTestApp());
    fakeApp = await bootFakeApp();

    await prisma.branch.create({ data: { id: BR_A, name: 'ChatFiles A' } });

    const mkStaff = async (id: string, role: StaffRole, phone: string) => {
      await prisma.user.create({
        data: { id, fullName: id, phone, role, passwordHash: await argon2.hash(STAFF_PASSWORD) },
      });
      await prisma.staffAssignment.create({ data: { userId: id, branchId: BR_A } });
      const res = await Request(app.getHttpServer())
        .post('/api/v1/auth/staff/login')
        .send({ phone, password: STAFF_PASSWORD });
      expect(res.status).toBe(201);
      tokens[id] = res.body.accessToken;
    };
    await mkStaff(U.recA, StaffRole.RECEPTIONIST, '+2019973001');
    await mkStaff(U.docA, StaffRole.DOCTOR, '+2019973002');

    await prisma.user.create({
      data: { id: P1.user, fullName: P1.nameAr, phone: P1.phone, isPatientAccount: true },
    });
    await prisma.patient.create({
      data: {
        id: P1.id,
        userId: P1.user,
        fullNameAr: P1.nameAr,
        mobile: P1.phone,
        createdByBranchId: BR_A,
      },
    });
    const req = await Request(app.getHttpServer())
      .post('/api/v1/auth/patient/otp/request')
      .send({ phone: P1.phone });
    expect(req.status).toBe(200);
    const ver = await Request(app.getHttpServer())
      .post('/api/v1/auth/patient/otp/verify')
      .send({ phone: P1.phone, code: '123456' });
    expect(ver.status).toBe(201);
    tokens[P1.user] = ver.body.data.access;
  });

  afterAll(async () => {
    if (!hadDevOtp) delete process.env.DEV_OTP;
    // The suites share cms_test and run serially in filename order —
    // chat-files.* runs BEFORE chat.test.ts, whose SA-inbox test pins the
    // EXACT global thread count. Cascade-delete this suite's thread (its
    // messages/files come with it) and its notifications so nothing leaks.
    await prisma.chatThread.deleteMany({ where: { patientId: P1.id } });
    await prisma.notification.deleteMany({
      where: { userId: { in: [U.recA, U.docA, P1.user] } },
    });
    await fakeApp.close();
    await app.close();
  });

  // A multipart part without a filename is a plain form field, not a file
  // part (RFC 7578) — superagent's { contentType }-only attach omits the
  // filename, so multer never sees a file. Pass one explicitly.
  const upload = (who: string, target: INestApplication, buffer: Buffer, contentType: string) =>
    Request(target.getHttpServer())
      .post('/api/v1/chat/files')
      .set('Authorization', `Bearer ${tokens[who]}`)
      .attach('file', buffer, { filename: 'upload.pdf', contentType });

  const sendMessage = (who: string, files: unknown[], body?: string) => {
    const r = Request(fakeApp.getHttpServer())
      .post(`/api/v1/chat/threads/${thread1}/messages`)
      .set('Authorization', `Bearer ${tokens[who]}`);
    return r.send(body === undefined ? { files } : { body, files });
  };

  it('no storage configured (test env) -> 503 storage_unavailable', async () => {
    const r = await upload(U.recA, app, PDF, 'application/pdf');
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('storage_unavailable');
  });

  it('staff upload (fake storage) -> 201 fileKey + uploadUrl + expiresIn; audit chat.file_uploaded written', async () => {
    const r = await upload(U.recA, fakeApp, PDF, 'application/pdf');
    expect(r.status).toBe(201);
    const data = r.body.data as { fileKey: string; uploadUrl: string; expiresIn: number };
    expect(data.fileKey).toMatch(
      new RegExp(`^chat/${U.recA}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$`),
    );
    expect(data.uploadUrl).toBe(`https://fake/put/${data.fileKey}`);
    expect(data.expiresIn).toBe(300);
    staffKey = data.fileKey;

    const rows = await prisma.auditLog.findMany({
      where: { action: 'chat.file_uploaded', entityId: staffKey },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].entityType).toBe('chat_file');
    expect(rows[0].actorId).toBe(U.recA);
    expect(rows[0].actorRole).toBe('RECEPTIONIST');
    expect(rows[0].after).toEqual({ contentType: 'application/pdf', bytes: PDF.length });
  });

  it('DOC -> 403 on POST /chat/files', async () => {
    const r = await upload(U.docA, fakeApp, PDF, 'application/pdf');
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('forbidden');
  });

  it('patient upload -> 201 with own key prefix chat/<userId>/', async () => {
    const r = await upload(P1.user, fakeApp, PDF, 'application/pdf');
    expect(r.status).toBe(201);
    const data = r.body.data as { fileKey: string; uploadUrl: string };
    expect(data.fileKey).toMatch(
      new RegExp(`^chat/${P1.user}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$`),
    );
    expect(data.uploadUrl).toBe(`https://fake/put/${data.fileKey}`);
  });

  it('disallowed content type -> 415 upload_type_not_allowed', async () => {
    const r = await upload(U.recA, fakeApp, Buffer.from('plain text'), 'text/plain');
    expect(r.status).toBe(415);
    expect(r.body.error.code).toBe('upload_type_not_allowed');
  });

  it('message with a file (fake key) -> 201 message, files[0].url = presigned GET', async () => {
    const me = await Request(fakeApp.getHttpServer())
      .get('/api/v1/chat/me')
      .set('Authorization', `Bearer ${tokens[P1.user]}`);
    expect(me.status).toBe(200);
    thread1 = me.body.data.threadId as string;

    const r = await sendMessage(P1.user, [
      { fileKey: staffKey, contentType: 'application/pdf', bytes: PDF.length },
    ]);
    expect(r.status).toBe(201);
    const files = r.body.data.files as Array<{
      contentType: string;
      bytes: number;
      url: string | null;
    }>;
    expect(files).toHaveLength(1);
    expect(files[0].contentType).toBe('application/pdf');
    expect(files[0].bytes).toBe(PDF.length);
    expect(files[0].url).toBe(`https://fake/get/${staffKey}`);
  });

  it('message with a bad fileKey (isChatFileKey false) -> 415 upload_type_not_allowed', async () => {
    const r = await sendMessage(P1.user, [
      { fileKey: 'uploads/evil.txt', contentType: 'application/pdf', bytes: 10 },
    ]);
    expect(r.status).toBe(415);
    expect(r.body.error.code).toBe('upload_type_not_allowed');
  });

  it('message file bytes > MAX_UPLOAD_BYTES -> 413 upload_too_large', async () => {
    const r = await sendMessage(P1.user, [
      { fileKey: staffKey, contentType: 'application/pdf', bytes: MAX_UPLOAD_BYTES + 1 },
    ]);
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('upload_too_large');
  });

  it('PHI: message body never appears in notification payloads (payload deep-equals { threadId })', async () => {
    const secretBody = 'confidential-hb-a1c-RESULT';
    const r = await sendMessage(P1.user, [
      { fileKey: staffKey, contentType: 'application/pdf', bytes: PDF.length },
    ], secretBody);
    expect(r.status).toBe(201);

    const rows = await prisma.notification.findMany({ where: { type: 'chat_message' } });
    const forThread = rows.filter(
      (n) => (n.payload as { threadId?: string })?.threadId === thread1,
    );
    expect(forThread.length).toBeGreaterThan(0); // REC-A is in scope for BR_A
    for (const n of forThread) {
      expect(n.payload).toEqual({ threadId: thread1 });
      expect(JSON.stringify(n.payload)).not.toContain(secretBody);
    }
  });
});
