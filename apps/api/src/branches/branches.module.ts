import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BranchesController } from './branches.controller';
import { BranchesService } from './branches.service';

@Module({
  imports: [AuthModule], // JwtModule (via AuthModule) for StaffJwtGuard
  controllers: [BranchesController],
  providers: [BranchesService],
})
export class BranchesModule {}
