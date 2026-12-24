import {
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, StaffRole } from '@prisma/client';
import { ErrorCode } from '@cms/shared';
import { PrismaService } from '../prisma/prisma.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notifications/notification.service';
import { STORAGE, domainError, isChatFileKey, validateUpload } from '../storage/storage';
import type { ObjectStorage } from '../storage/storage';
import { SendChatMessageDto } from './chat.dto';

/**
 * R7: the one-shot front-desk steering reply. Fixed constant (stable string),
 * bilingual (AR/EN), no PHI, no medical content — it steers clinical questions
 * to the front desk instead of answering them (AGENTS §D).
 */
export const CLINIC_AUTO_REPLY =
  'مرحباً! تم استلام رسالتك وسيرد عليك فريق الاستقبال قريباً. لأي استفسار طبي يرجى التوجه إلى مكتب الاستقبال مباشرةً.\n' +
  'Hello! We have received your message and our front desk team will reply shortly. For any clinical question, please see the front desk directly.';

export interface ThreadDto {
  threadId: string;
  createdAt: Date;
}

export interface ThreadListItem {
  threadId: string;
  patientNameAr: string;
  mobile: string;
  lastMessageAt: Date | null;
  /** Last message body truncated to 80 chars, or '[file]' when the last message carries files. */
  lastPreview: string | null;
}

export interface MessageFileDto {
  id: string;
  name: string | null;
  contentType: string;
  bytes: number;
  /** Presigned GET URL when object storage is available, else null. */
  url: string | null;
}

export interface MessageDto {
  id: string;
  threadId: string;
  senderType: 'PATIENT' | 'STAFF';
  senderId: string | null;
  autoReply: boolean;
  body: string;
  createdAt: Date;
  files: MessageFileDto[];
}

/**
 * The shared send result (REST controller and WS gateway are both consumers):
 * the created message, the R7 auto-reply row when this send created it
 * (null otherwise — the one-shot check is per-thread, so a non-null
 * autoReply also marks the thread's FIRST message ever: threads are lazily
 * created by the patient's /chat/me, staff cannot send before that, and the
 * first patient send always creates the auto-reply), and the thread's
 * creator branch for the staff-room new-thread event.
 */
export interface SendResult {
  message: MessageDto;
  autoReply: MessageDto | null;
  branchId: string | null;
}

const PREVIEW_CHARS = 80;

type MessageWithFiles = Prisma.ChatMessageGetPayload<{ include: { files: true } }>;

/**
 * Chat (docs/01-prd.md F10/F11, Task 8): one thread per patient (patientId
 * unique), lazily created with the patient's creator branch (R11).
 * Self-scoping is 404 (never 403): foreign patients and cross-branch staff
 * reads leak no thread existence. Staff message reads are audited
 * (chat.thread_viewed); patient reads are not.
 */
@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly branchScope: BranchScopeService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
  ) {}

  /** GET /chat/me: the caller's own thread, created on first use (R11). */
  async patientThread(patientUserId: string): Promise<ThreadDto> {
    const patient = await this.prisma.patient.findUnique({
      where: { userId: patientUserId },
      select: { id: true, createdByBranchId: true },
    });
    if (!patient) throw this.notFound();
    const thread = await this.prisma.chatThread.upsert({
      where: { patientId: patient.id },
      create: { patientId: patient.id, branchId: patient.createdByBranchId },
      update: {},
    });
    return { threadId: thread.id, createdAt: thread.createdAt };
  }

  /** Staff inbox: threads in the caller's branches; threads with no branch are SA-only (R11). */
  async staffThreads(principal: StaffPrincipal): Promise<ThreadListItem[]> {
    const threads = await this.prisma.chatThread.findMany({
      where: this.branchScope.isUnscoped(principal)
        ? {}
        : { branchId: { in: principal.branchIds } },
      include: {
        patient: true,
        messages: { include: { files: true }, orderBy: { createdAt: 'desc' }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
    });
    return threads.map((t) => {
      const last = t.messages[0];
      return {
        threadId: t.id,
        patientNameAr: t.patient.fullNameAr,
        mobile: t.patient.mobile,
        lastMessageAt: last?.createdAt ?? null,
        lastPreview: last ? (last.files.length > 0 ? '[file]' : last.body.slice(0, PREVIEW_CHARS)) : null,
      };
    });
  }

  /** Staff read: branch-scoped (404 outside scope) and audited chat.thread_viewed. */
  async threadMessages(
    principal: StaffPrincipal,
    threadId: string,
    page: number,
    perPage: number,
  ): Promise<MessageDto[]> {
    const thread = await this.assertStaffThread(principal, threadId);
    await this.audit.append({
      actorId: principal.userId,
      actorRole: principal.role,
      action: 'chat.thread_viewed',
      entityType: 'chat_thread',
      entityId: threadId,
      branchId: thread.branchId,
    });
    return this.loadMessages(threadId, page, perPage);
  }

  /** Patient read: own thread only (404 otherwise, never 403). No audit. */
  async patientMessages(
    patientUserId: string,
    threadId: string,
    page: number,
    perPage: number,
  ): Promise<MessageDto[]> {
    await this.assertPatientThread(patientUserId, threadId);
    return this.loadMessages(threadId, page, perPage);
  }

  /** Staff send: branch-scoped, then the shared send core (Task 10 reuses it for WS). */
  async send(principal: StaffPrincipal, threadId: string, input: SendChatMessageDto): Promise<SendResult> {
    const thread = await this.assertStaffThread(principal, threadId);
    return this.coreSend(thread, 'STAFF', principal.userId, input);
  }

  /** Patient send: own thread only, then the shared send core. */
  async patientSend(patientUserId: string, threadId: string, input: SendChatMessageDto): Promise<SendResult> {
    const thread = await this.assertPatientThread(patientUserId, threadId);
    return this.coreSend(thread, 'PATIENT', patientUserId, input);
  }

  // ---------- internals ----------

  private async coreSend(
    thread: { id: string; branchId: string | null; patientId: string },
    senderType: 'PATIENT' | 'STAFF',
    senderId: string,
    input: SendChatMessageDto,
  ): Promise<SendResult> {
    const body = input.body ?? '';
    const files = input.files ?? [];
    if (body.length === 0 && files.length === 0) {
      throw new UnprocessableEntityException({
        error: { code: ErrorCode.ChatMessageEmpty, message: 'Provide a body or files' },
      });
    }
    for (const f of files) {
      // Re-check the key shape at send time (the upload endpoint is Task 9):
      // only keys minted by storageKeyFor can ever be attached.
      if (!isChatFileKey(f.fileKey)) {
        // Task 9 pin: a forged/foreign key is rejected like a bad upload type.
        throw domainError(
          ErrorCode.UploadTypeNotAllowed,
          'Invalid chat file key',
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        );
      }
      validateUpload(f.contentType, f.bytes); // 415/413 domain errors (Task 3)
    }

    const now = new Date();
    const txResult = await this.prisma.$transaction(async (tx) => {
      // R7: per-thread advisory lock as the FIRST statement — serializes the
      // count + insert so concurrent first-sends cannot both see count 0 and
      // both insert an auto-reply (READ COMMITTED; released at commit).
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${thread.id}))`);
      // R7: the auto-reply fires EXACTLY ONCE per thread — none may already
      // exist with senderType STAFF or autoReply true (checked before the
      // insert inside the transaction).
      const existingStaffOrAuto = await tx.chatMessage.count({
        where: { threadId: thread.id, OR: [{ senderType: 'STAFF' }, { autoReply: true }] },
      });
      const created = await tx.chatMessage.create({
        data: {
          threadId: thread.id,
          senderType,
          senderId,
          body,
          // Explicit createdAt: within one transaction the DB-side now() would
          // give the pair the SAME timestamp, making within-page ordering
          // nondeterministic. now / now+1ms keeps the pair strictly ordered.
          createdAt: now,
          files: {
            create: files.map((f) => ({
              storageKey: f.fileKey,
              contentType: f.contentType,
              bytes: f.bytes,
              name: f.name ?? null,
              uploadedBy: senderId,
            })),
          },
        },
      });
      let autoReplyRow: { id: string } | null = null;
      if (senderType === 'PATIENT' && existingStaffOrAuto === 0) {
        autoReplyRow = await tx.chatMessage.create({
          data: {
            threadId: thread.id,
            senderType: 'STAFF',
            senderId: null,
            autoReply: true,
            body: CLINIC_AUTO_REPLY,
            createdAt: new Date(now.getTime() + 1),
          },
        });
      }
      return { created, autoReplyRow };
    });

    await this.notifySend(thread, senderType, senderId);
    const stored = await this.prisma.chatMessage.findUniqueOrThrow({
      where: { id: txResult.created.id },
      include: { files: true },
    });
    const autoReplyStored = txResult.autoReplyRow
      ? await this.prisma.chatMessage.findUniqueOrThrow({
          where: { id: txResult.autoReplyRow.id },
          include: { files: true },
        })
      : null;
    return {
      message: await this.toMessageDto(stored),
      autoReply: autoReplyStored ? await this.toMessageDto(autoReplyStored) : null,
      branchId: thread.branchId,
    };
  }

  /**
   * R8: patient -> every ACTIVE SA/BA/REC whose branch scope covers the thread
   * (SA always; null-branch threads reach SA only), in_app + sms, payload is
   * { threadId } ONLY (never the body). Staff -> patient, in_app only.
   */
  private async notifySend(thread: { id: string; branchId: string | null; patientId: string }, senderType: 'PATIENT' | 'STAFF', senderId: string): Promise<void> {
    if (senderType === 'PATIENT') {
      const inScope = await this.prisma.user.findMany({
        where: {
          active: true,
          role: { in: [StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN, StaffRole.RECEPTIONIST] },
          ...(thread.branchId
            ? {
                OR: [
                  { role: StaffRole.SUPER_ADMIN },
                  { staffAssignments: { some: { branchId: thread.branchId } } },
                ],
              }
            : { role: StaffRole.SUPER_ADMIN }),
        },
        select: { id: true },
      });
      for (const u of inScope) {
        if (u.id === senderId) continue;
        await this.notifications.notify(u.id, 'chat_message', { threadId: thread.id });
      }
      return;
    }
    const patient = await this.prisma.patient.findUnique({
      where: { id: thread.patientId },
      select: { userId: true },
    });
    if (patient?.userId) {
      await this.notifications.notify(patient.userId, 'chat_message', { threadId: thread.id }, { sms: false });
    }
  }

  private async loadMessages(threadId: string, page: number, perPage: number): Promise<MessageDto[]> {
    // Newest-first pagination, then re-ordered ascending within the page so
    // page 1 is the start of the conversation.
    const rows = await this.prisma.chatMessage.findMany({
      where: { threadId },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * perPage,
      take: perPage,
      include: { files: true },
    });
    rows.reverse();
    return Promise.all(rows.map((m) => this.toMessageDto(m)));
  }

  private async toMessageDto(m: MessageWithFiles): Promise<MessageDto> {
    return {
      id: m.id,
      threadId: m.threadId,
      senderType: m.senderType,
      senderId: m.senderId,
      autoReply: m.autoReply,
      body: m.body,
      createdAt: m.createdAt,
      files: await Promise.all(
        m.files.map(async (f) => ({
          id: f.id,
          name: f.name,
          contentType: f.contentType,
          bytes: f.bytes,
          url: await this.fileUrl(f.storageKey),
        })),
      ),
    };
  }

  private async fileUrl(storageKey: string): Promise<string | null> {
    if (!this.storage.available) return null;
    try {
      return await this.storage.presignGet(storageKey);
    } catch {
      // A presign failure must not break message reads; the file simply has no URL.
      return null;
    }
  }

  private async assertStaffThread(principal: StaffPrincipal, threadId: string) {
    const thread = await this.prisma.chatThread.findUnique({ where: { id: threadId } });
    if (!thread) throw this.notFound();
    const visible =
      this.branchScope.isUnscoped(principal) ||
      (thread.branchId !== null && principal.branchIds.includes(thread.branchId));
    if (!visible) throw this.notFound();
    return thread;
  }

  private async assertPatientThread(patientUserId: string, threadId: string) {
    const thread = await this.prisma.chatThread.findUnique({
      where: { id: threadId },
      include: { patient: { select: { userId: true } } },
    });
    if (!thread || thread.patient.userId !== patientUserId) throw this.notFound();
    return thread;
  }

  private notFound() {
    return new NotFoundException({ error: { code: ErrorCode.ThreadNotFound, message: 'Not found' } });
  }
}
