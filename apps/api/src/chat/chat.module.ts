import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { StorageModule } from '../storage/storage.module';
import { ChatController, ChatTokenGuard } from './chat.controller';
import { ChatFilesController } from './chat-files.controller';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';

/**
 * Chat (Phase 3, Task 8; WebSocket gateway added in Task 10, ADR-0007).
 * StorageModule provides STORAGE (non-global);
 * RbacModule (JwtModule, BranchScopeService, RolesGuard) and NotificationsModule
 * are global but imported explicitly for clarity. AuditService is global.
 */
@Module({
  imports: [RbacModule, NotificationsModule, StorageModule],
  controllers: [ChatController, ChatFilesController],
  providers: [ChatService, ChatTokenGuard, ChatGateway],
  exports: [ChatService],
})
export class ChatModule {}
