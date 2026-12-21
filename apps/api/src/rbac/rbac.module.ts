import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BranchScopeService } from './branch-scope.service';
import { RolesGuard } from './roles.guard';

/**
 * Global RBAC + JWT infrastructure. JwtModule lives here (not in AuthModule) so
 * any module can use StaffJwtGuard without importing AuthModule — keeping the
 * module graph acyclic (Auth -> Rbac, Audit -> Rbac; no cycles).
 */
@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow('JWT_ACCESS_SECRET'),
        signOptions: { expiresIn: config.getOrThrow('JWT_ACCESS_TTL') },
      }),
    }),
  ],
  providers: [BranchScopeService, RolesGuard],
  exports: [BranchScopeService, RolesGuard, JwtModule],
})
export class RbacModule {}
