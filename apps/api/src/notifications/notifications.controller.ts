import { Controller, Get, HttpCode, Param, Post, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { AnyAuthedGuard } from '../auth/any-authed.guard';
import { NotificationService } from './notification.service';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/**
 * /me/notifications (Phase 3, Task 11; docs/06-api-design.md — "GET
 * /notifications" implemented as /me/notifications to match the existing
 * /me/* patient pattern): the caller's OWN notification rows for EITHER
 * portal type — the token's `type` claim decides which user (AnyAuthedGuard).
 * Own-data only: no audit rows.
 * - GET /me/notifications?limit=  (default 20, max 100; unread first)
 * - POST /me/notifications/{id}/read (stamps readAt; foreign id -> 404 not_found)
 */
@Controller('me')
@UseGuards(AnyAuthedGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationService) {}

  @Get('notifications')
  async list(
    @Query('limit') limit?: string,
    @Req() req?: { user?: { type: 'staff' | 'patient'; userId: string } },
  ) {
    if (!req?.user) throw new UnauthorizedException({ error: { code: 'unauthorized', message: 'Missing principal' } });
    return { data: await this.notifications.listForUser(req.user.userId, parseLimit(limit)) };
  }

  @Post('notifications/:id/read')
  @HttpCode(200)
  async markRead(
    @Param('id') id: string,
    @Req() req: { user: { type: 'staff' | 'patient'; userId: string } },
  ) {
    return { data: await this.notifications.markRead(req.user.userId, id) };
  }
}

/** Query-string int (house pattern, cf. billing.controller positiveInt): garbage falls back to the default, never NaN/500; capped at 100. */
function parseLimit(value: string | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, n);
}
