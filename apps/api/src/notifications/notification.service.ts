import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SMS_SENDER, SmsSender } from './sms.sender';

/** Portal notification row (Phase 3, Task 11) — no internal columns (status/attempts/lastError). */
export interface PortalNotificationRow {
  id: string;
  type: string;
  channel: string;
  payload: Prisma.JsonValue;
  createdAt: Date;
  readAt: Date | null;
}

/**
 * Best-effort notification fan-out (docs/01-prd.md F10, T12):
 * one logical event -> in_app row (always delivered/stored) + sms row.
 * SMS failures never propagate: the row stays `pending` with attempts and
 * lastError so a retry pass (Task 10 job runner) can pick it up.
 */
@Injectable()
export class NotificationService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
  ) {}

  /**
   * @param opts.sms defaults to true (today's behavior). `{ sms: false }` writes
   * the in_app row only — no sms row at all (R8: staff->patient chat messages).
   */
  async notify(
    userId: string,
    type: string,
    payload: Prisma.InputJsonValue = {},
    opts: { sms?: boolean } = {},
  ): Promise<void> {
    await this.prisma.notification.create({
      data: { userId, channel: 'in_app', type, payload, status: 'sent' },
    });
    if (opts.sms === false) return;
    const smsRow = await this.prisma.notification.create({
      data: { userId, channel: 'sms', type, payload, status: 'pending' },
    });

    const recipient = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true },
    });
    if (!recipient?.phone) {
      await this.prisma.notification.update({
        where: { id: smsRow.id },
        data: { status: 'failed', lastError: 'no phone on user' },
      });
      return;
    }

    try {
      const ok = await this.sms.send(recipient.phone, this.smsText(type, payload));
      await this.prisma.notification.update({
        where: { id: smsRow.id },
        data: ok
          ? { status: 'sent' }
          : { status: 'pending', attempts: { increment: 1 }, lastError: 'sender returned false' },
      });
    } catch (err) {
      // Best-effort (F10): the app never fails because of SMS.
      await this.prisma.notification.update({
        where: { id: smsRow.id },
        data: {
          status: 'pending',
          attempts: { increment: 1 },
          lastError: String(err instanceof Error ? err.message : err).slice(0, 500),
        },
      });
    }
  }

  /**
   * GET /me/notifications (Phase 3, Task 11): the caller's OWN rows only,
   * unread first (readAt null first), then newest first. Own-data read:
   * no audit row.
   */
  async listForUser(userId: string, limit: number): Promise<PortalNotificationRow[]> {
    const rows = await this.prisma.notification.findMany({
      where: { userId },
      orderBy: [{ readAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
      take: limit,
    });
    return rows.map((r) => this.toPortalRow(r));
  }

  /**
   * POST /me/notifications/{id}/read (Phase 3, Task 11): stamps readAt on the
   * caller's OWN row; foreign or unknown id -> 404 not_found (never 403 —
   * no existence leak).
   */
  async markRead(userId: string, notificationId: string): Promise<PortalNotificationRow> {
    const row = await this.prisma.notification.findUnique({ where: { id: notificationId } });
    if (!row || row.userId !== userId) {
      throw new NotFoundException({ error: { code: 'not_found', message: 'Not found' } });
    }
    const updated = await this.prisma.notification.update({
      where: { id: notificationId },
      data: { readAt: new Date() },
    });
    return this.toPortalRow(updated);
  }

  private toPortalRow(r: {
    id: string;
    type: string;
    channel: string;
    payload: Prisma.JsonValue;
    createdAt: Date;
    readAt: Date | null;
  }): PortalNotificationRow {
    return { id: r.id, type: r.type, channel: r.channel, payload: r.payload, createdAt: r.createdAt, readAt: r.readAt };
  }

  private smsText(type: string, payload: Prisma.InputJsonValue): string {
    // Templating stays minimal until the real gateway is chosen; no PHI beyond
    // the appointment slot is needed for booking/reminder/cancel messages.
    const slot = (payload as Record<string, unknown>)['slotStart'] ? ` on ${String((payload as Record<string, unknown>)['slotStart'])}` : '';
    switch (type) {
      case 'booking_confirm':
        return `Your appointment is confirmed${slot}.`;
      case 'appointment_reminder':
        return `Reminder: your appointment is due${slot}.`;
      case 'appointment_cancelled':
        return `Your appointment has been cancelled${slot}.`;
      case 'checked_in':
        return 'You have been checked in. Please see the reception.';
      default:
        return `Notification: ${type}${slot}.`;
    }
  }
}
