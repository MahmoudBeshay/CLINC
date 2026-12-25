import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * Chat WebSocket gateway (Phase 3, Task 10, ADR-0007):
 * - JWT auth via Sec-WebSocket-Protocol: access.<jwt> (R13) — bad token -> close 4401
 * - rooms `thread:{id}` with events chat:join / chat:send / chat:typing
 * - chat:send reuses the ChatService core (REST and WS share one path):
 *   persisted message + R7 one-shot auto-reply + R8 notification rows (asserted in DB)
 * - typing is relayed to the room EXCLUDING the sender, ephemeral — never
 *   persisted, never audited
 * - self-scoping over WS: a foreign patient's join -> chat:error
 *   { code: 'thread_not_found' } (never 403) and the client is not in the room
 * - REST sends fan out over WS too (fix wave): the controller and the WS
 *   path share the gateway broadcast methods — a message created via REST
 *   reaches every socket in the room, the R7 auto-reply arrives as its own
 *   chat:msg, and a brand-new thread (first message ever) emits chat:thread
 *   { threadId, branchId } to the staff room (all staff sockets join it at
 *   connect time; clients refetch their thread list on receipt)
 *
 * Wire format (platform-ws): JSON { event, data } in both directions.
 * Fixtures use the ch-ws-* prefix and mobiles unique across ALL test files
 * (shared cms_test DB, single patient.mobile unique index).
 */
const BR_A = 'ch-ws-a';
const BR_B = 'ch-ws-b';
const U = { sa: 'ch-ws-usr-sa', recA: 'ch-ws-usr-rec-a' };
const P1 = { user: 'ch-ws-usr-p1', id: 'ch-ws-pat-1', phone: '+20109608301', nameAr: 'مريض وس أ' };
const P2 = { user: 'ch-ws-usr-p2', id: 'ch-ws-pat-2', phone: '+20109608302', nameAr: 'مريض وس ب' };
const STAFF_PASSWORD = 'ChatWS-Test-Password-1!';

type Envelope = { event: string; data: Record<string, unknown> };

interface WsConn {
  ws: WebSocket;
  /** Every envelope received (already-consumed events are spliced out by next()). */
  events: Envelope[];
  send(event: string, data?: Record<string, unknown>): void;
  /** Next unconsumed envelope with this event name (arrival order); rejects on timeout. */
  next(event: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** Wait a quiet window — used to assert that something did NOT arrive. */
  waitQuiet(ms: number): Promise<void>;
  close(): void;
}

function connect(port: number, protocol?: string): Promise<WsConn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/v1/ws`,
      protocol === undefined ? [] : [protocol],
    );
    const waiters: { event: string; resolve: (data: Record<string, unknown>) => void }[] = [];
    const conn: WsConn = {
      ws,
      events: [],
      send(event, data) {
        ws.send(JSON.stringify(data === undefined ? { event } : { event, data }));
      },
      next(event, timeoutMs = 10_000) {
        return new Promise<Record<string, unknown>>((res, rej) => {
          const i = conn.events.findIndex((e) => e.event === event);
          if (i !== -1) {
            res(conn.events.splice(i, 1)[0].data);
            return;
          }
          const timer = setTimeout(() => {
            const j = waiters.findIndex((w) => w.event === event);
            if (j !== -1) waiters.splice(j, 1);
            rej(new Error(`timed out waiting for "${event}"`));
          }, timeoutMs);
          waiters.push({
            event,
            resolve: (data) => {
              clearTimeout(timer);
              res(data);
            },
          });
        });
      },
      waitQuiet(ms) {
        return new Promise((res) => setTimeout(res, ms));
      },
      close() {
        ws.close();
      },
    };
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { event: string; data?: Record<string, unknown> };
      const data = msg.data ?? {};
      conn.events.push({ event: msg.event, data });
      const j = waiters.findIndex((w) => w.event === msg.event);
      if (j !== -1) waiters[j].resolve(data);
    });
    ws.on('open', () => resolve(conn));
    ws.on('error', reject);
  });
}

/** Quiet window for "nothing should arrive" assertions (localhost — generous). */
const QUIET_MS = 300;

describe('chat WebSocket gateway (Phase 3, Task 10)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port = 0;
  const staffTokens: Record<string, string> = {};
  const patientTokens: Record<string, string> = {};
  let thread1 = '';
  const open: WsConn[] = [];

  // Fixed OTP code so the seed-less test can mint patient tokens via the real
  // OTP flow. Set only if the caller environment hasn't already set it.
  const hadDevOtp = 'DEV_OTP' in process.env;

  beforeAll(async () => {
    if (!hadDevOtp) process.env.DEV_OTP = '123456';
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    await prisma.branch.create({ data: { id: BR_A, name: 'ChatWS A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'ChatWS B' } });

    const mkStaff = async (id: string, role: StaffRole, phone: string, branchId?: string) => {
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
    await mkStaff(U.sa, StaffRole.SUPER_ADMIN, '+2019974001');
    await mkStaff(U.recA, StaffRole.RECEPTIONIST, '+2019974002', BR_A);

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
    for (const c of open) c.close();
    if (!hadDevOtp) delete process.env.DEV_OTP;
    await app.close();
  });

  const join = async (c: WsConn, threadId: string): Promise<void> => {
    c.send('chat:join', { threadId });
    const data = await c.next('chat:joined');
    expect(data.threadId).toBe(threadId);
  };

  it('bad token -> socket closed 4401', async () => {
    const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, ['access.not-a-jwt']);
      ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      ws.on('error', (err) => reject(err));
    });
    expect(closeInfo.code).toBe(4401);
  });

  it('chat:send over WS persists + fans out to staff + auto-reply (R7) + notifications (R8)', async () => {
    const p1 = await connect(port, `access.${patientTokens[P1.user]}`);
    open.push(p1);

    // P1's own thread (R11: created lazily, branch = createdByBranchId).
    const me = await Request(app.getHttpServer())
      .get('/api/v1/chat/me')
      .set('Authorization', `Bearer ${patientTokens[P1.user]}`);
    expect(me.status).toBe(200);
    thread1 = me.body.data.threadId as string;
    await join(p1, thread1);

    const rec = await connect(port, `access.${staffTokens[U.recA]}`);
    open.push(rec);
    await join(rec, thread1);

    // Staff join is audited chat.thread_viewed (written by the shared service core).
    const audited = await prisma.auditLog.findMany({
      where: {
        action: 'chat.thread_viewed',
        entityType: 'chat_thread',
        entityId: thread1,
        actorId: U.recA,
      },
    });
    expect(audited.length).toBeGreaterThanOrEqual(1);

    expect(await prisma.chatMessage.count({ where: { threadId: thread1 } })).toBe(0);

    p1.send('chat:send', { threadId: thread1, body: 'hello from ws' });

    // Fan-out to the room: the joined staff member receives the message.
    const toRec = await rec.next('chat:msg');
    expect(toRec.threadId).toBe(thread1);
    const recMsg = toRec.message as { threadId: string; body: string; senderType: string };
    expect(recMsg.threadId).toBe(thread1);
    expect(recMsg.body).toBe('hello from ws');
    expect(recMsg.senderType).toBe('PATIENT');

    // The sender is in the room too.
    const toP1 = await p1.next('chat:msg');
    expect((toP1.message as { body: string }).body).toBe('hello from ws');

    // DB: the persisted patient message + the one-shot auto-reply (R7).
    const rows = await prisma.chatMessage.findMany({ where: { threadId: thread1 } });
    expect(rows).toHaveLength(2);
    expect(rows.find((m) => m.body === 'hello from ws')?.senderType).toBe('PATIENT');
    expect(rows.find((m) => m.autoReply)?.senderType).toBe('STAFF');

    // R8: in_app notification row for the in-scope staff member, payload { threadId } ONLY.
    const notif = await prisma.notification.findMany({
      where: { userId: U.recA, type: 'chat_message', channel: 'in_app' },
    });
    expect(notif).toHaveLength(1);
    expect(notif[0].payload).toEqual({ threadId: thread1 });
  });

  it('typing is relayed to the other side only and never persisted', async () => {
    const p1 = await connect(port, `access.${patientTokens[P1.user]}`);
    open.push(p1);
    await join(p1, thread1);
    const rec = await connect(port, `access.${staffTokens[U.recA]}`);
    open.push(rec);
    await join(rec, thread1);

    const before = await prisma.chatMessage.count({ where: { threadId: thread1 } });

    p1.send('chat:typing', { threadId: thread1 });

    const toRec = await rec.next('chat:typing');
    expect(toRec.threadId).toBe(thread1);
    expect(toRec.from).toBe(P1.user);

    // The sender never receives its own typing.
    await p1.waitQuiet(QUIET_MS);
    expect(p1.events.filter((e) => e.event === 'chat:typing')).toHaveLength(0);

    // Ephemeral: no message row, no audit row.
    expect(await prisma.chatMessage.count({ where: { threadId: thread1 } })).toBe(before);
    expect(await prisma.auditLog.count({ where: { action: 'chat.typing' } })).toBe(0);
  });

  it('chat:typing with a missing/invalid threadId -> chat:error thread_not_found (not silently ignored)', async () => {
    const rec = await connect(port, `access.${staffTokens[U.recA]}`);
    open.push(rec);
    rec.send('chat:typing', { threadId: 'nope' });
    const err = await rec.next('chat:error');
    expect(err.code).toBe('thread_not_found');
  });

  it('REST patient send fans out over WS: joined staff gets the message, the auto-reply as its own chat:msg, and chat:thread on a brand-new thread', async () => {
    // P2's own thread — brand new (R11: branch = createdByBranchId = BR_B).
    const me = await Request(app.getHttpServer())
      .get('/api/v1/chat/me')
      .set('Authorization', `Bearer ${patientTokens[P2.user]}`);
    expect(me.status).toBe(200);
    const thread2 = me.body.data.threadId as string;

    const sa = await connect(port, `access.${staffTokens[U.sa]}`);
    open.push(sa);
    await join(sa, thread2);

    const sent = await Request(app.getHttpServer())
      .post(`/api/v1/chat/threads/${thread2}/messages`)
      .set('Authorization', `Bearer ${patientTokens[P2.user]}`)
      .send({ body: 'rest patient send' });
    expect(sent.status).toBe(201);

    // The REST-created message reaches the joined staff socket.
    const toSa = await sa.next('chat:msg');
    const msg = toSa.message as { threadId: string; body: string; senderType: string; autoReply: boolean };
    expect(toSa.threadId).toBe(thread2);
    expect(msg.threadId).toBe(thread2);
    expect(msg.body).toBe('rest patient send');
    expect(msg.senderType).toBe('PATIENT');
    expect(msg.autoReply).toBe(false);

    // The R7 auto-reply row arrives as its OWN chat:msg with the flag set.
    const toSaAuto = await sa.next('chat:msg');
    const auto = toSaAuto.message as { autoReply: boolean; senderType: string };
    expect(toSaAuto.threadId).toBe(thread2);
    expect(auto.autoReply).toBe(true);
    expect(auto.senderType).toBe('STAFF');

    // Brand-new thread (first message ever): the connected staff socket — in
    // the staff room since connect time — gets chat:thread with the thread's
    // creator branch.
    const ev = await sa.next('chat:thread');
    expect(ev.threadId).toBe(thread2);
    expect(ev.branchId).toBe(BR_B);
  });

  it('REST staff send fans out over WS: the joined patient gets the message', async () => {
    const me = await Request(app.getHttpServer())
      .get('/api/v1/chat/me')
      .set('Authorization', `Bearer ${patientTokens[P2.user]}`);
    const thread2 = me.body.data.threadId as string;

    const p2 = await connect(port, `access.${patientTokens[P2.user]}`);
    open.push(p2);
    await join(p2, thread2);

    const sent = await Request(app.getHttpServer())
      .post(`/api/v1/chat/threads/${thread2}/messages`)
      .set('Authorization', `Bearer ${staffTokens[U.sa]}`)
      .send({ body: 'rest staff send' });
    expect(sent.status).toBe(201);

    const toP2 = await p2.next('chat:msg');
    const msg = toP2.message as { body: string; senderType: string; autoReply: boolean };
    expect(toP2.threadId).toBe(thread2);
    expect(msg.body).toBe('rest staff send');
    expect(msg.senderType).toBe('STAFF');
    expect(msg.autoReply).toBe(false);
  });

  it('patient cannot join a foreign thread (self-scope via WS) -> chat:error thread_not_found and no messages', async () => {
    const p1 = await connect(port, `access.${patientTokens[P1.user]}`);
    open.push(p1);
    await join(p1, thread1);

    const p2 = await connect(port, `access.${patientTokens[P2.user]}`);
    open.push(p2);
    p2.send('chat:join', { threadId: thread1 });
    const err = await p2.next('chat:error');
    expect(err.code).toBe('thread_not_found');

    // p2 is not in the room: a message p1 sends does NOT reach p2.
    p1.send('chat:send', { threadId: thread1, body: 'snoop probe' });
    await p1.next('chat:msg'); // sender echo
    await p2.waitQuiet(QUIET_MS);
    expect(p2.events.filter((e) => e.event === 'chat:msg')).toHaveLength(0);
  });
});
