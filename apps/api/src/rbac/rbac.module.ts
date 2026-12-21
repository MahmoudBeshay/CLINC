import { Global, Module } from '@nestjs/common';
import { BranchScopeService } from './branch-scope.service';
import { RolesGuard } from './roles.guard';

@Global()
@Module({
  providers: [BranchScopeService, RolesGuard],
  exports: [BranchScopeService, RolesGuard],
})
export class RbacModule {}
