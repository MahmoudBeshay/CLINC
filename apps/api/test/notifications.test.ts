import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { createTestApp } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { NotificationService } from '../src/notifications/notification.service';
import { SMS_SENDER, NoneSmsSender, SmsSender } from '../src/notifications/sms.sender';

/**
 * Notification fan-out (docs/01-prd.md F10, docs/07-threat-model.md T12):
 * every event writes in_app + sms rows; SMS is BEST-EFFORT — failures leave
 * the row pending/retry and never throw to the caller.
 */
describe('notification fan-out (in_app + sms, best-effort)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let notifier: NotificationService;
  const userId = 'ntfy-user-1';

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    notifier = app.get(NotificationService);
    await prisma.user.create({
      data: { id: userId, fullName: 'Ntfy Pat', phone: '+201300000010', isPatientAccount: true },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    NoneSmsSender.outbox.length = 0;
  });

  it('wires the none SMS provider by default (SMS_PROVIDER unset)', () => {
    expect(app.get(SMS_SENDER)).toBeInstanceOf(NoneSmsSender);
  });

  it('notify creates in_app + sms rows and delivers via the sender', async () => {
    await notifier.notify(userId, 'booking_confirm', { appointmentId: 'ap-1', slotStart: '2026-12-28T06:00:00.000Z' });

    const rows = await prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    const channels = rows.map((r) => r.channel).sort();
    expect(channels).toEqual(['in_app', 'sms']);
    expect(rows.every((r) => r.type === 'booking_confirm')).toBe(true);
    expect(rows.filter((r) => r.channel === 'sms')[0].status).toBe('sent');
    expect(NoneSmsSender.outbox).toHaveLength(1);
    expect(NoneSmsSender.outbox[0].to).toBe('+201300000010');
  });

  it('sender failure leaves the sms row pending (attempts=1, lastError set) and never throws', async () => {
    const failingSender = { send: async () => false } as SmsSender;
    const failingNotifier = new NotificationService(prisma, failingSender);
    const before = (await prisma.notification.count({ where: { userId } })) as number;

    let threw = false;
    try {
      await failingNotifier.notify(userId, 'appointment_reminder', { appointmentId: 'ap-2' });
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);

    const newRows = (
      await prisma.notification.findMany({
        where: { userId, type: 'appointment_reminder' },
      })
    ).sort((a, b) => a.channel.localeCompare(b.channel));
    expect(newRows).toHaveLength(2);
    const sms = newRows.find((r) => r.channel === 'sms')!;
    const inApp = newRows.find((r) => r.channel === 'in_app')!;
    expect(sms.status).toBe('pending');
    expect(sms.attempts).toBe(1);
    expect(sms.lastError).toBeTruthy();
    expect(inApp.status).toBe('sent'); // in-app delivery is not affected
    expect((await prisma.notification.count({ where: { userId } })) as number).toBe(before + 2);
  });
});
