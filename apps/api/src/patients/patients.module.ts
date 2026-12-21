import { Global, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { RbacModule } from '../rbac/rbac.module';
import { PatientMeController, PatientOtpController } from './patient-otp.controller';
import { PatientOtpService } from './patient-otp.service';

/**
 * Patients module (Phase 1): OTP auth + self endpoints now; staff-side CRUD
 * joins in the same module (Task 5). Global so Task 5's controller can
 * reuse the services without import churn.
 */
@Global()
@Module({
  imports: [RbacModule, AuditModule],
  controllers: [PatientOtpController, PatientMeController],
  providers: [PatientOtpService],
  exports: [PatientOtpService],
})
export class PatientsModule {}
