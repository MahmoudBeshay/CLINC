import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { StaffRole } from '@prisma/client';

/**
 * Chat REST API (Phase 3, Task 8):
 * - lazily-created patient threads (R11: branchId = patient.createdByBranchId)
 * - staff inbox for SA/BA/REC (DOC 403), branch-scoped per R11
 * - self-scoping: 404 thread_not_found (never 403) for foreign patients and
 *   cross-branch staff reads
 * - one-shot front-desk auto-reply after the first patient message (R7)
 * - notifications (R8): payload is { threadId } ONLY — the message body never
 *   leaves; patient send -> in_app+sms for in-scope staff; staff send ->
 *   in_app only for the patient (no sms row)
 * - audit: staff message reads write chat.thread_viewed; patient reads don't
 */
const BR_A = 'ch-a';
const BR_B = 'ch-b';
const U = { sa: 'ch-usr-sa', baA: 'ch-usr-ba-a', recA: 'ch-usr-rec-a', docA: 'ch-usr-doc-a' };
// Mobile must be unique across ALL test files (shared cms_test DB, single
// patient.mobile unique index): payments.test.ts owns +20109600201.
const P1 = { user: 'ch-usr-p1', id: 'ch-pat-1', phone: '+20109608201', nameAr: 'مريض شات أ' };
const P2 = { user: 'ch-usr-p2', id: 'ch-pat-2', phone: '+20109600202', nameAr: 'مريض شات ب' };
const STAFF_PASSWORD = 'Chat-Test-Password-1!';
const LONG_BODY = 'x'.repeat(120);

type Msg = {
  id: string;
  threadId: string;
  senderType: string;
  senderId: string | null;
  autoReply: boolean;
  body: string;
  createdAt: string;
  files: unknown[];
};
type ThreadItem = {
  threadId: string;
  patientNameAr: string;
  mobile: string;
  lastMessageAt: string | null;
  lastPreview: string | null;
};

describe('chat REST API (Phase 3, Task 8)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const staffTokens: Record<string, string> = {};
  const patientTokens: Record<string, string> = {};
  let thread1 = '';
  let thread2 = '';

  // Fixed OTP codes so the seed-less test can mint patient tokens via the
  // real OTP flow. Set only if the caller environment hasn't already set it.
  const hadDevOtp = 'DEV_OTP' in process.env;

  beforeAll(async () => {
    if (!hadDevOtp) process.env.DEV_OTP = '123456';
    ({ app, prisma } = await createTestApp());
    await app.listen(0);

    await prisma.branch.create({ data: { id: BR_A, name: 'Chat A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'Chat B' } });

    const staffPhones: Record<string, string> = {
      [U.sa]: '+2019972001',
      [U.baA]: '+2019972002',
      [U.recA]: '+2019972003',
      [U.docA]: '+2019972004',
    };
    const mkStaff = async (id: string, role: StaffRole, branchId?: string) => {
      const phone = staffPhones[id];
      await prisma.user.create({
        data: { id, fullName: id, phone, role, passwordHash: await argon2.hash(STAFF_PASSWORD) },
      });
      if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
      const res = await Request(app.getHttpServer())
        .post('/api/v1/auth/staff/login')
        .send({ phone, password: STAFF_PASSWORD });
      expect(res.status).toBe(201);
      staffTokens[id] = res.body.accessToken;
    };
    await mkStaff(U.sa, StaffRole.SUPER_ADMIN);
    await mkStaff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await mkStaff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await mkStaff(U.docA, StaffRole.DOCTOR, BR_A); // no inbox (Task 8: DOC 403)

    const mkPatient = async (p: typeof P1, branchId: string) => {
      await prisma.user.create({
        data: { id: p.user, fullName: p.nameAr, phone: p.phone, isPatientAccount: true },
      });
      await prisma.patient.create({
        data: {
          id: p.id,
          userId: p.user,
          fullNameAr: p.nameAr,
          mobile: p.phone,
          createdByBranchId: branchId,
        },
      });
      // Mint a token through the real OTP flow with the fixed DEV_OTP code.
      const req = await Request(app.getHttpServer())
        .post('/api/v1/auth/patient/otp/request')
        .send({ phone: p.phone });
      expect(req.status).toBe(200);
      const ver = await Request(app.getHttpServer())
        .post('/api/v1/auth/patient/otp/verify')
        .send({ phone: p.phone, code: '123456' });
      expect(ver.status).toBe(201);
      patientTokens[p.user] = ver.body.data.access;
    };
    await mkPatient(P1, BR_A);
    await mkPatient(P2, BR_B);
  });

  afterAll(async () => {
    if (!hadDevOtp) delete process.env.DEV_OTP;
    await app.close();
  });

  type Method = 'get' | 'post';
  const asStaff = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](`/api/v1${url}`).set('Authorization', `Bearer ${staffTokens[who]}`);
    return body === undefined ? r : r.send(body);
  };
  const asPatient = (who: string, method: Method, url: string, body?: Record<string, unknown>) => {
    const r = Request(app.getHttpServer())[method](`/api/v1${url}`).set('Authorization', `Bearer ${patientTokens[who]}`);
    return body === undefined ? r : r.send(body);
  };

  it('patient thread: GET /chat/me creates the thread once (R11 branch)', async () => {
    const first = await asPatient(P1.user, 'get', '/chat/me');
    expect(first.status).toBe(200);
    thread1 = first.body.data.threadId as string;
    expect(first.body.data.createdAt).toBeTruthy();

    const second = await asPatient(P1.user, 'get', '/chat/me');
    expect(second.status).toBe(200);
    expect(second.body.data.threadId).toBe(thread1);

    const row = await prisma.chatThread.findUnique({ where: { id: thread1 } });
    expect(row?.branchId).toBe(BR_A); // R11: patient.createdByBranchId at creation
  });

  it('send: patient -> 201 message; auto-reply appended exactly once (R7)', async () => {
    // Dynamic import: at RED time the chat module doesn't exist yet, so this
    // test fails on the import while the others fail on 404s.
    const { CLINIC_AUTO_REPLY } = await import('../src/chat/chat.service');

    const s1 = await asPatient(P1.user, 'post', `/chat/threads/${thread1}/messages`, {
      body: 'first message',
    });
    expect(s1.status).toBe(201);
    expect(s1.body.data.senderType).toBe('PATIENT');
    expect(s1.body.data.autoReply).toBe(false);
    expect(s1.body.data.body).toBe('first message');

    let res = await asPatient(P1.user, 'get', `/chat/threads/${thread1}/messages`);
    expect(res.status).toBe(200);
    let rows = res.body.data as Msg[];
    expect(rows).toHaveLength(2);
    expect(rows[0].body).toBe('first message');
    expect(rows[1].autoReply).toBe(true);
    expect(rows[1].senderType).toBe('STAFF');
    expect(rows[1].senderId).toBeNull();
    expect(rows[1].body).toBe(CLINIC_AUTO_REPLY);

    const s2 = await asPatient(P1.user, 'post', `/chat/threads/${thread1}/messages`, {
      body: LONG_BODY,
    });
    expect(s2.status).toBe(201);
    res = await asPatient(P1.user, 'get', `/chat/threads/${thread1}/messages`);
    rows = res.body.data as Msg[];
    expect(rows).toHaveLength(3); // no second auto-reply after the 2nd patient send
    expect(rows.filter((m) => m.autoReply)).toHaveLength(1);
    expect(rows[2].body).toBe(LONG_BODY);
  });

  it('staff inbox: BA-A sees br-a thread only; REC-A same; SA sees both; DOC-A -> 403 on /chat/threads', async () => {
    const me2 = await asPatient(P2.user, 'get', '/chat/me');
    expect(me2.status).toBe(200);
    thread2 = me2.body.data.threadId as string;
    const row2 = await prisma.chatThread.findUnique({ where: { id: thread2 } });
    expect(row2?.branchId).toBe(BR_B);

    const baA = await asStaff(U.baA, 'get', '/chat/threads');
    expect(baA.status).toBe(200);
    const baItems = baA.body.data as ThreadItem[];
    expect(baItems).toHaveLength(1);
    expect(baItems[0].threadId).toBe(thread1);
    expect(baItems[0].patientNameAr).toBe(P1.nameAr);
    expect(baItems[0].mobile).toBe(P1.phone);
    expect(baItems[0].lastPreview).toBe(LONG_BODY.slice(0, 80)); // truncated at 80
    expect(typeof baItems[0].lastMessageAt).toBe('string');

    const recA = await asStaff(U.recA, 'get', '/chat/threads');
    expect(recA.status).toBe(200);
    const recItems = recA.body.data as ThreadItem[];
    expect(recItems).toHaveLength(1);
    expect(recItems[0].threadId).toBe(thread1);

    const sa = await asStaff(U.sa, 'get', '/chat/threads');
    expect(sa.status).toBe(200);
    // Shared cms_test DB: other suites (e.g. chat-ws) create their own threads
    // and the SA inbox is branch-unscoped — filter to this suite's threads.
    const saItems = (sa.body.data as ThreadItem[]).filter(
      (t) => t.threadId === thread1 || t.threadId === thread2,
    );
    expect(saItems).toHaveLength(2);
    expect(saItems.map((t) => t.threadId).sort()).toEqual([thread1, thread2].sort());
    const empty = saItems.find((t) => t.threadId === thread2)!;
    expect(empty.lastMessageAt).toBeNull();
    expect(empty.lastPreview).toBeNull();

    const doc = await asStaff(U.docA, 'get', '/chat/threads');
    expect(doc.status).toBe(403);
    expect(doc.body.error.code).toBe('forbidden');

    // No inbox for doctors: 403 on the message routes too (all chat endpoints).
    const docMsgs = await asStaff(U.docA, 'get', `/chat/threads/${thread1}/messages`);
    expect(docMsgs.status).toBe(403);
    expect(docMsgs.body.error.code).toBe('forbidden');
    const docSend = await asStaff(U.docA, 'post', `/chat/threads/${thread1}/messages`, {
      body: 'nope',
    });
    expect(docSend.status).toBe(403);
    expect(docSend.body.error.code).toBe('forbidden');
  });

  it('self-scope: patient-2 gets 404 thread_not_found on patient-1 thread (REST list + messages + send)', async () => {
    const list = await asPatient(P2.user, 'get', `/chat/threads/${thread1}/messages`);
    expect(list.status).toBe(404);
    expect(list.body.error.code).toBe('thread_not_found');

    const send = await asPatient(P2.user, 'post', `/chat/threads/${thread1}/messages`, {
      body: 'snooping',
    });
    expect(send.status).toBe(404);
    expect(send.body.error.code).toBe('thread_not_found');

    // Cross-branch staff read is a 404 too (R11: never 403, no existence leak).
    const cross = await asStaff(U.baA, 'get', `/chat/threads/${thread2}/messages`);
    expect(cross.status).toBe(404);
    expect(cross.body.error.code).toBe('thread_not_found');

    // Nothing leaked into the thread.
    const msgs = await asPatient(P1.user, 'get', `/chat/threads/${thread1}/messages`);
    expect(msgs.status).toBe(200);
    expect(msgs.body.data).toHaveLength(3);
  });

  it('notifications (R8): patient send -> in_app+sms rows for BA-A & REC-A & SA (3 users x 2 rows), payload { threadId } ONLY (no body); staff send -> in_app row for the patient, NO sms row', async () => {
    const s = await asPatient(P1.user, 'post', `/chat/threads/${thread1}/messages`, {
      body: 'notification probe',
    });
    expect(s.status).toBe(201);

    // 3 patient sends (this test + the two from the auto-reply test) x
    // 3 staff users (SA/BA-A/REC-A) x (in_app + sms) = 18 rows; DOC-A none.
    const staffRows = await prisma.notification.findMany({
      where: { type: 'chat_message', userId: { in: [U.sa, U.baA, U.recA] } },
    });
    expect(staffRows).toHaveLength(18);
    const countBy = new Map<string, number>();
    for (const r of staffRows) {
      const k = `${r.userId}:${r.channel}`;
      countBy.set(k, (countBy.get(k) ?? 0) + 1);
    }
    for (const u of [U.sa, U.baA, U.recA]) {
      expect(countBy.get(`${u}:in_app`)).toBe(3);
      expect(countBy.get(`${u}:sms`)).toBe(3);
    }
    expect(await prisma.notification.count({ where: { type: 'chat_message', userId: U.docA } })).toBe(0);

    // Payload is { threadId } ONLY — the message body must never leak.
    for (const r of staffRows) {
      expect(r.payload).toEqual({ threadId: thread1 });
      expect(JSON.stringify(r.payload)).not.toContain('notification probe');
    }

    const staffSend = await asStaff(U.baA, 'post', `/chat/threads/${thread1}/messages`, {
      body: 'staff says hello',
    });
    expect(staffSend.status).toBe(201);

    const patRows = await prisma.notification.findMany({
      where: { type: 'chat_message', userId: P1.user },
    });
    expect(patRows).toHaveLength(1);
    expect(patRows[0].channel).toBe('in_app');
    expect(patRows[0].payload).toEqual({ threadId: thread1 });
    expect(await prisma.notification.count({ where: { userId: P1.user, channel: 'sms' } })).toBe(0);
  });

  it('empty body+files -> 422 chat_message_empty; >4000 chars -> 400', async () => {
    const empty = await asPatient(P1.user, 'post', `/chat/threads/${thread1}/messages`, {});
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe('chat_message_empty');

    const noFiles = await asPatient(P1.user, 'post', `/chat/threads/${thread1}/messages`, {
      files: [],
    });
    expect(noFiles.status).toBe(422);
    expect(noFiles.body.error.code).toBe('chat_message_empty');

    const tooLong = await asPatient(P1.user, 'post', `/chat/threads/${thread1}/messages`, {
      body: 'x'.repeat(4001),
    });
    expect(tooLong.status).toBe(400);
  });

  it('audit: staff GET messages writes chat.thread_viewed (entityType chat_thread, actor BA-A); patient reads do NOT audit', async () => {
    const before = await prisma.auditLog.count({ where: { action: 'chat.thread_viewed' } });
    const read = await asStaff(U.baA, 'get', `/chat/threads/${thread1}/messages`);
    expect(read.status).toBe(200);
    const rows = await prisma.auditLog.findMany({
      where: { action: 'chat.thread_viewed' },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows).toHaveLength(before + 1);
    const row = rows[rows.length - 1];
    expect(row.entityType).toBe('chat_thread');
    expect(row.entityId).toBe(thread1);
    expect(row.actorId).toBe(U.baA);
    expect(row.actorRole).toBe('BRANCH_ADMIN');

    const patRead = await asPatient(P1.user, 'get', `/chat/threads/${thread1}/messages`);
    expect(patRead.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'chat.thread_viewed' } })).toBe(before + 1);
  });

  it('concurrency (R7): 5 parallel patient first-sends -> exactly ONE auto-reply', async () => {
    // thread2 belongs to P2 and has received no messages yet (it was created
    // lazily by the inbox test), so these 5 parallel sends are all FIRST-sends.
    // Under READ COMMITTED without a per-thread lock, two transactions can
    // both read count 0 and both insert an auto-reply. This is a race: it may
    // not fail on the pre-fix code on every run (evidence protocol: repeat).
    const sends = await Promise.all(
      [0, 1, 2, 3, 4].map((i) =>
        asPatient(P2.user, 'post', `/chat/threads/${thread2}/messages`, {
          body: `race body ${i}`,
        }),
      ),
    );
    for (const s of sends) expect(s.status).toBe(201);

    const rows = await prisma.chatMessage.findMany({ where: { threadId: thread2 } });
    expect(rows).toHaveLength(6);
    const autos = rows.filter((m) => m.autoReply);
    expect(autos).toHaveLength(1);
    expect(rows.filter((m) => m.senderType === 'PATIENT')).toHaveLength(5);
    expect(new Set(rows.filter((m) => m.senderType === 'PATIENT').map((m) => m.body))).toEqual(
      new Set(['race body 0', 'race body 1', 'race body 2', 'race body 3', 'race body 4']),
    );

    // The auto-reply must be strictly ordered after the patient message of
    // the transaction that fired it (explicit createdAt, +1 ms).
    const auto = autos[0];
    const twin = rows.find((m) => !m.autoReply && auto.createdAt.getTime() - m.createdAt.getTime() === 1);
    expect(twin).toBeDefined();
  });
});
