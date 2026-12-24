import { Body, CanActivate, Controller, ForbiddenException, Get, Injectable, Param, Post, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { StaffRole } from '@prisma/client';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { PatientJwtGuard } from '../patients/patient-jwt.guard';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { SendChatMessageDto } from './chat.dto';

type PatientPrincipal = { type: 'patient'; userId: string };
export type ChatPrincipal = StaffPrincipal | PatientPrincipal;

/** Inbox roles (docs/02-roles-permissions.md): doctors have no chat access. */
const CHAT_STAFF_ROLES: StaffRole[] = [
  StaffRole.SUPER_ADMIN,
  StaffRole.BRANCH_ADMIN,
  StaffRole.RECEPTIONIST,
];

/**
 * Auth for the message routes, which are shared by both portals (the brief's
 * route table maps GET/POST /chat/threads/{id}/messages to "staff / PAT
 * owner"). Verifies either token type and attaches the typed principal; all
 * authorization (branch scope, self-scope, roles) stays in the service.
 */
@Injectable()
export class ChatTokenGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: Parameters<CanActivate['canActivate']>[0]): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw this.unauthorized();

    let claims: { sub: string; type: string; role?: string; branchIds?: string[] };
    try {
      claims = await this.jwt.verifyAsync(header.slice(7), {
        secret: this.config.getOrThrow('JWT_ACCESS_SECRET'),
      });
    } catch {
      throw this.unauthorized();
    }
    if (claims.type === 'patient') {
      req.user = { type: 'patient', userId: claims.sub } satisfies PatientPrincipal;
      return true;
    }
    if (claims.type === 'staff' && claims.role) {
      if (!CHAT_STAFF_ROLES.includes(claims.role as StaffRole)) throw this.forbidden();
      req.user = {
        type: 'staff',
        userId: claims.sub,
        role: claims.role as StaffRole,
        branchIds: claims.branchIds ?? [],
      } satisfies StaffPrincipal;
      return true;
    }
    throw this.unauthorized();
  }

  private forbidden() {
    return new ForbiddenException({
      error: { code: 'forbidden', message: 'No chat access for this role' },
    });
  }

  private unauthorized() {
    return new UnauthorizedException({
      error: { code: 'unauthorized', message: 'Missing or invalid token' },
    });
  }
}

/**
 * Chat (Phase 3, Task 8):
 * GET /chat/me (PAT — lazy own thread, R11),
 * GET /chat/threads (SA/BA/REC — DOC 403; branch-scoped inbox),
 * GET|POST /chat/threads/{id}/messages (staff OR thread owner; self-scope
 * 404s, R7 auto-reply on first patient send, R8 notifications, staff reads
 * audited chat.thread_viewed).
 */
@Controller('chat')
export class ChatController {
  constructor(
    private readonly chat: ChatService,
    private readonly gateway: ChatGateway,
  ) {}

  @Get('me')
  @UseGuards(PatientJwtGuard)
  async me(@Req() req: { user: PatientPrincipal }) {
    return { data: await this.chat.patientThread(req.user.userId) };
  }

  @Get('threads')
  @UseGuards(StaffJwtGuard, RolesGuard)
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.BRANCH_ADMIN, StaffRole.RECEPTIONIST)
  async threads(@Req() req: { user: StaffPrincipal }) {
    return { data: await this.chat.staffThreads(req.user) };
  }

  @Get('threads/:id/messages')
  @UseGuards(ChatTokenGuard)
  async messages(
    @Req() req: { user: ChatPrincipal },
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
  ) {
    const paging = parsePaging({ page, per_page: perPage });
    const data =
      req.user.type === 'patient'
        ? await this.chat.patientMessages(req.user.userId, id, paging.page, paging.perPage)
        : await this.chat.threadMessages(req.user, id, paging.page, paging.perPage);
    return { data };
  }

  @Post('threads/:id/messages')
  @UseGuards(ChatTokenGuard)
  async send(@Param('id') id: string, @Body() dto: SendChatMessageDto, @Req() req: { user: ChatPrincipal }) {
    const result =
      req.user.type === 'patient'
        ? await this.chat.patientSend(req.user.userId, id, dto)
        : await this.chat.send(req.user, id, dto);
    // ADR-0007 fan-out: the same broadcast the WS chat:send path uses — every
    // socket in the room (including the REST sender's own) gets the created
    // message and the R7 auto-reply row when this send created it. A non-null
    // autoReply marks the thread's first message ever (see SendResult), which
    // also notifies the staff room so connected inboxes refetch.
    this.gateway.broadcastMessage(id, result.message);
    if (result.autoReply) {
      this.gateway.broadcastMessage(id, result.autoReply);
      this.gateway.broadcastThread(id, result.branchId);
    }
    return { data: result.message };
  }
}

function parsePaging(query: { page?: string; per_page?: string }): { page: number; perPage: number } {
  const page = Number(query.page);
  const perPage = Number(query.per_page);
  return {
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    perPage: Number.isInteger(perPage) && perPage >= 1 && perPage <= 100 ? perPage : 50,
  };
}
