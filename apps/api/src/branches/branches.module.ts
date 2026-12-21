import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { BranchesController } from './branches.controller';
import { BranchesService } from './branches.service';

@Module({
  imports: [RbacModule], // JwtModule + guards for StaffJwtGuard/RolesGuard
  controllers: [BranchesController],
  providers: [BranchesService],
})
export class BranchesModule {}
