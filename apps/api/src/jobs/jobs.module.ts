import { Global, Module } from '@nestjs/common';
import { JobsService } from './jobs.service';
import { RemindersProcessor } from './reminders.processor';

@Global()
@Module({
  providers: [JobsService, RemindersProcessor],
  exports: [JobsService],
})
export class JobsModule {}
