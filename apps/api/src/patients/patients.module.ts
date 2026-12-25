import { Global, Module } from '@nestjs/common';
import { AppointmentsModule } from '../appointments/appointments.module';
import { AuditModule } from '../audit/audit.module';
import { BillingModule } from '../billing/billing.module';
import { RbacModule } from '../rbac/rbac.module';
import { PatientMeController, PatientOtpController } from './patient-otp.controller';
import { PatientOtpService } from './patient-otp.service';
import { PatientPortalController } from './patient-portal.controller';
import { PatientSelfScope } from './patient-self-scope';
import { PatientsController } from './patients.controller';
import { PatientsService } from './patients.service';

/**
 * Patients module (Phase 1): OTP auth + self endpoints now; staff-side CRUD
 * joins in the same module (Task 5). Global so Task 5's controller can
 * reuse the services without import churn.
 */
@Global()
@Module({
  imports: [RbacModule, AuditModule, AppointmentsModule, BillingModule],
  controllers: [PatientOtpController, PatientMeController, PatientPortalController, PatientsController],
  providers: [PatientOtpService, PatientsService, PatientSelfScope],
  exports: [PatientOtpService, PatientsService, PatientSelfScope],
})
export class PatientsModule {}
