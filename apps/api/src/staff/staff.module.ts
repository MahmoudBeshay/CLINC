import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { StaffController } from './staff.controller';
import { StaffService } from './staff.service';

@Module({
  imports: [RbacModule],
  controllers: [StaffController],
  providers: [StaffService],
})
export class StaffModule {}
