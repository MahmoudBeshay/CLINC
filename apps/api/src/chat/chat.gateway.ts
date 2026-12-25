import { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { IncomingMessage } from 'node:http';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import WebSocket from 'ws';
import { StaffRole } from '@prisma/client';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { ChatService, MessageDto, SendResult } from './chat.service';
import { SendChatMessageDto } from './chat.dto';
import { SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';

type PatientPrincipal = { type: 'patient'; userId: string };
type Principal = StaffPrincipal | PatientPrincipal;

/**
 * A ws client with the authenticated principal attached. The `data` slot is
 * the socket.io convention from the brief — ws allows arbitrary instance
 * properties, but @types/ws does not declare it, hence the narrow extension.
 */
interface AuthedClient extends WebSocket {
  data?: { principal: Principal };
}

/** Chat staff roles (docs/02-roles-permissions.md): doctors have no chat access. */
const CHAT_STAFF_ROLES: StaffRole[] = [
  StaffRole.SUPER_ADMIN,
  StaffRole.BRANCH_ADMIN,
  StaffRole.RECEPTIONIST,
];

const ACCESS_PREFIX = 'access.';

/** All connected staff clients join this room at connect (new-thread events). */
const STAFF_ROOM = 'staff';

/** Thread ids are UUIDs (Prisma @default(uuid())); the typing frame must match. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Chat WebSocket gateway (Phase 3, Task 10, ADR-0007): the same NestJS
 * process and port as the HTTP app — one in-process gateway, no extra infra.
 *
 * - Handshake auth (R13): `Sec-WebSocket-Protocol: access.<jwt>` (a browser
 *   may comma-list subprotocols — the access.* entry is taken). Verified with
 *   the same secret/claims as the REST guards (ADR-0005: `type` is 'staff' or
 *   'patient'); invalid/missing/unknown -> close 4401.
 * - Rooms are `thread:{id}`, kept in a Map here (platform-ws is the raw ws
 *   package — there is no socket.io-style `server.in()`).
 * - Events (wire format is JSON { event, data } both ways):
 *     chat:join   { threadId } -> visibility check (same 404/403 rules as
 *                   REST) -> join room -> audit chat.thread_viewed (staff
 *                   only) -> 'chat:joined' { threadId } or 'chat:error'
 *     chat:send   { threadId, body?, files? } -> ChatService send (the SAME
 *                   core as REST: validation, R7 auto-reply, R8
 *                   notifications; file presigns inside the message DTO) ->
 *                   the same broadcast methods as the REST controller:
 *                   'chat:msg' { threadId, message } to the room (all
 *                   members, including the sender), the R7 auto-reply row
 *                   as its own 'chat:msg', and 'chat:thread'
 *                   { threadId, branchId } to the staff room when this was
 *                   the thread's first message ever
 *     chat:typing { threadId } -> relay 'chat:typing' { threadId, from } to
 *                   the room EXCLUDING the sender — ephemeral, never
 *                   persisted, never audited. A missing/invalid threadId
 *                   (not a UUID) -> 'chat:error' { code: 'thread_not_found' }
 *                   to the sender instead of being silently dropped
 * - Staff clients join the `staff` room at connect time (new-thread events
 *   only; clients refetch their thread list — visibility filtering stays
 *   server-side in the list API). Patient clients do not.
 * - Errors are 'chat:error' { code } with the same codes as the REST
 *   envelope ({ error: { code } }): thread_not_found (self-scope is 404,
 *   never 403), forbidden (no chat role), chat_message_empty,
 *   validation_failed, upload_* — unknown errors rethrow (logged upstream).
 */
@WebSocketGateway({ path: 'api/v1/ws' })
export class ChatGateway {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly chat: ChatService,
  ) {}

  private readonly rooms = new Map<string, Set<AuthedClient>>();

  /** R13: verify access.<jwt> from the handshake; bad/missing -> close 4401. */
  handleConnection(client: WebSocket, request: IncomingMessage): void {
    const principal = this.verify(request);
    if (!principal) {
      client.close(4401, 'unauthorized');
      return;
    }
    (client as AuthedClient).data = { principal };
    // New-thread events reach every connected staff client (patients are not
    // in the staff room — they have no inbox to refresh).
    if (principal.type === 'staff') this.joinRoom(client as AuthedClient, STAFF_ROOM);
    client.on('close', () => this.leaveAllRooms(client as AuthedClient));
  }

  @SubscribeMessage('chat:join')
  async onJoin(client: WebSocket, payload: { threadId?: unknown }): Promise<void> {
    const principal = this.principalOf(client);
    if (!principal) {
      client.close(4401, 'unauthorized');
      return;
    }
    if (this.noChatAccess(principal)) {
      this.sendEvent(client, 'chat:error', { code: 'forbidden' });
      return;
    }
    const threadId = typeof payload?.threadId === 'string' ? payload.threadId : null;
    if (!threadId) {
      this.sendEvent(client, 'chat:error', { code: 'thread_not_found' });
      return;
    }
    try {
      if (principal.type === 'staff') {
        // The shared REST path: branch-scoped visibility (404 outside scope,
        // never 403) and the chat.thread_viewed audit row for staff reads.
        await this.chat.threadMessages(principal, threadId, 1, 1);
      } else {
        // Self-scope: own thread only (404, never 403). Patient reads are not
        // audited (same rule as REST).
        await this.chat.patientMessages(principal.userId, threadId, 1, 1);
      }
    } catch (err) {
      const code = this.errorCode(err);
      if (code) {
        this.sendEvent(client, 'chat:error', { code });
        return;
      }
      throw err;
    }
    this.joinRoom(client as AuthedClient, this.roomKey(threadId));
    this.sendEvent(client, 'chat:joined', { threadId });
  }

  @SubscribeMessage('chat:send')
  async onSend(
    client: WebSocket,
    payload: { threadId?: unknown; body?: unknown; files?: unknown },
  ): Promise<void> {
    const principal = this.principalOf(client);
    if (!principal) {
      client.close(4401, 'unauthorized');
      return;
    }
    if (this.noChatAccess(principal)) {
      this.sendEvent(client, 'chat:error', { code: 'forbidden' });
      return;
    }
    const threadId = typeof payload?.threadId === 'string' ? payload.threadId : null;
    if (!threadId) {
      this.sendEvent(client, 'chat:error', { code: 'thread_not_found' });
      return;
    }

    // Same boundary validation as REST: WS payloads do not pass through the
    // global ValidationPipe, so the DTO is validated explicitly with the same
    // options (whitelist + forbidNonWhitelisted).
    const dto = plainToInstance(SendChatMessageDto, { body: payload.body, files: payload.files });
    const violations = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    if (violations.length > 0) {
      this.sendEvent(client, 'chat:error', { code: 'validation_failed' });
      return;
    }

    let result: SendResult;
    try {
      // One core for REST and WS: visibility, R7 one-shot auto-reply, R8
      // notifications, file presigns inside the returned message DTO.
      result =
        principal.type === 'staff'
          ? await this.chat.send(principal, threadId, dto)
          : await this.chat.patientSend(principal.userId, threadId, dto);
    } catch (err) {
      const code = this.errorCode(err);
      if (code) {
        this.sendEvent(client, 'chat:error', { code });
        return;
      }
      throw err;
    }

    // The SAME fan-out as the REST path (deduplicated broadcast methods).
    this.fanOutSend(threadId, result);
  }

  // ---------- broadcast methods (shared by the WS path and REST controller) ----------

  /**
   * ADR-0007 fan-out: every socket in the thread room — including the
   * sender's own — receives the persisted message. The REST controller calls
   * this after every successful send, so REST-created messages reach live
   * clients exactly like WS-created ones.
   */
  broadcastMessage(threadId: string, message: MessageDto): void {
    this.emitToRoom(this.roomKey(threadId), 'chat:msg', { threadId, message });
  }

  /**
   * New-thread event for the staff room: fired when a thread's first message
   * ever is persisted (REST or WS). Clients that do not know the threadId
   * refetch their thread list; visibility filtering stays server-side in the
   * list API (branch scope / R11 null-branch SA-only).
   */
  broadcastThread(threadId: string, branchId: string | null): void {
    this.emitToRoom(STAFF_ROOM, 'chat:thread', { threadId, branchId });
  }

  /** Created message + the R7 auto-reply row when the send created it. */
  private fanOutSend(threadId: string, result: SendResult): void {
    this.broadcastMessage(threadId, result.message);
    if (result.autoReply) {
      this.broadcastMessage(threadId, result.autoReply);
      this.broadcastThread(threadId, result.branchId);
    }
  }

  @SubscribeMessage('chat:typing')
  onTyping(client: WebSocket, payload: { threadId?: unknown }): void {
    const principal = this.principalOf(client);
    if (!principal) {
      client.close(4401, 'unauthorized');
      return;
    }
    if (this.noChatAccess(principal)) {
      this.sendEvent(client, 'chat:error', { code: 'forbidden' });
      return;
    }
    const threadId = typeof payload?.threadId === 'string' ? payload.threadId : null;
    if (!threadId || !UUID_RE.test(threadId)) {
      // Same rejection as every other endpoint: a thread id must be a UUID,
      // so a missing/invalid frame reports thread_not_found to the sender.
      this.sendEvent(client, 'chat:error', { code: 'thread_not_found' });
      return;
    }
    const room = this.rooms.get(this.roomKey(threadId));
    if (!room) return; // valid id, empty room: nothing to relay, no error
    // Relay to the room EXCLUDING the sender. Ephemeral by contract: the
    // event never reaches the database and is never audited.
    const frame = JSON.stringify({ event: 'chat:typing', data: { threadId, from: principal.userId } });
    for (const other of room) {
      if (other !== client && other.readyState === WebSocket.OPEN) other.send(frame);
    }
  }

  // ---------- internals ----------

  private principalOf(client: WebSocket): Principal | null {
    return (client as AuthedClient).data?.principal ?? null;
  }

  /** Same rules as the REST guards: staff roles without chat access are 403 there. */
  private noChatAccess(principal: Principal): boolean {
    return principal.type === 'staff' && !CHAT_STAFF_ROLES.includes(principal.role);
  }

  /**
   * R13 handshake auth: Sec-WebSocket-Protocol `access.<jwt>`. The same
   * JWT_ACCESS_SECRET and claim shape as StaffJwtGuard/PatientJwtGuard
   * (ADR-0005: `type` is 'staff' | 'patient'). Any failure -> null (4401).
   */
  private verify(request: IncomingMessage): Principal | null {
    const header = request.headers['sec-websocket-protocol'];
    if (typeof header !== 'string') return null;
    const entry = header
      .split(',')
      .map((p) => p.trim())
      .find((p) => p.startsWith(ACCESS_PREFIX));
    if (!entry) return null;

    let claims: { sub?: string; type?: string; role?: string; branchIds?: string[] };
    try {
      claims = this.jwt.verify<{ sub?: string; type?: string; role?: string; branchIds?: string[] }>(
        entry.slice(ACCESS_PREFIX.length),
        { secret: this.config.getOrThrow('JWT_ACCESS_SECRET') },
      );
    } catch {
      return null;
    }
    if (claims.type === 'patient' && typeof claims.sub === 'string') {
      return { type: 'patient', userId: claims.sub };
    }
    if (claims.type === 'staff' && typeof claims.sub === 'string' && typeof claims.role === 'string') {
      return {
        type: 'staff',
        userId: claims.sub,
        role: claims.role as StaffRole,
        branchIds: Array.isArray(claims.branchIds) ? claims.branchIds : [],
      };
    }
    return null;
  }

  private roomKey(threadId: string): string {
    return `thread:${threadId}`;
  }

  private joinRoom(client: AuthedClient, key: string): void {
    let room = this.rooms.get(key);
    if (!room) {
      room = new Set();
      this.rooms.set(key, room);
    }
    room.add(client);
  }

  private leaveAllRooms(client: AuthedClient): void {
    for (const [key, room] of this.rooms) {
      room.delete(client);
      if (room.size === 0) this.rooms.delete(key);
    }
  }

  private emitToRoom(key: string, event: string, data: Record<string, unknown>): void {
    const room = this.rooms.get(key);
    if (!room) return;
    const frame = JSON.stringify({ event, data });
    for (const member of room) {
      if (member.readyState === WebSocket.OPEN) member.send(frame);
    }
  }

  private sendEvent(client: WebSocket, event: string, data: Record<string, unknown>): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ event, data }));
    }
  }

  /**
   * Map a domain error thrown by the shared ChatService core to the WS
   * 'chat:error' code — the same { error: { code } } envelope as REST
   * (docs/06-api-design.md). Null for anything else (rethrow, logged upstream).
   */
  private errorCode(err: unknown): string | null {
    if (err instanceof HttpException) {
      const res = err.getResponse();
      if (res && typeof res === 'object') {
        const code = (res as { error?: { code?: unknown } }).error?.code;
        if (typeof code === 'string') return code;
      }
    }
    return null;
  }
}
