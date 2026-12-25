import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { envSchema } from './config/env';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { RbacModule } from './rbac/rbac.module';
import { BranchesModule } from './branches/branches.module';
import { StaffModule } from './staff/staff.module';
import { DoctorsModule } from './doctors/doctors.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PatientsModule } from './patients/patients.module';
import { AppointmentsModule } from './appointments/appointments.module';
import { VisitsModule } from './visits/visits.module';
import { BillingModule } from './billing/billing.module';
import { ReportsModule } from './reports/reports.module';
import { JobsModule } from './jobs/jobs.module';
import { CatalogModule } from './catalog/catalog.module';
import { LabsModule } from './labs/labs.module';
import { ChatModule } from './chat/chat.module';
import { StorageModule } from './storage/storage.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (config: Record<string, unknown>) => envSchema.parse(config),
    }),
    PrismaModule,
    HealthModule,
    AuthModule,
    RbacModule,
    BranchesModule,
    StaffModule,
    DoctorsModule,
    NotificationsModule,
    PatientsModule,
    AppointmentsModule,
    VisitsModule,
    BillingModule,
    ReportsModule,
    JobsModule,
    CatalogModule,
    LabsModule,
    ChatModule,
    StorageModule,
  ],
})
export class AppModule {}
