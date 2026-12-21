import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RemindersProcessor } from './reminders.processor';

interface JobRow {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
}

/**
 * Postgres-backed job runner (ADR-0006): row-locked claims make it safe to
 * run in N api copies later. 30s interval; max 3 attempts, then FAILED.
 * Disabled under NODE_ENV=test — tests drive claimAndRun() directly.
 */
@Injectable()
export class JobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobsService.name);
  private readonly workerId = crypto.randomUUID();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly reminders: RemindersProcessor,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.get<string>('NODE_ENV') === 'test') return;
    void this.safeRun();
    this.timer = setInterval(() => void this.safeRun(), 30_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private safeRun(): void {
    this.claimAndRun().catch((e) => this.logger.error(`job loop run failed: ${String(e)}`));
  }

  /** Claim due jobs (FOR UPDATE SKIP LOCKED) and dispatch them. Returns claim count. */
  async claimAndRun(): Promise<number> {
    const jobs = await this.prisma.$queryRaw<JobRow[]>`
      UPDATE "job"
      SET "status" = 'RUNNING', "lockedBy" = ${this.workerId}, "updatedAt" = now()
      WHERE "id" IN (
        SELECT "id" FROM "job"
        WHERE "status" = 'QUEUED' AND "runAfter" <= now()
        ORDER BY "runAfter"
        LIMIT 5
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "type", "payload", "attempts"
    `;
    for (const job of jobs) {
      await this.dispatch(job);
    }
    return jobs.length;
  }

  private async dispatch(job: JobRow): Promise<void> {
    try {
      switch (job.type) {
        case 'appointment_reminder':
          await this.reminders.run(job.payload as { appointmentId: string });
          break;
        default:
          // Unknown types are completed, not retried (nothing would fix them).
          break;
      }
      await this.prisma.job.update({
        where: { id: job.id },
        data: { status: 'DONE', lockedBy: null, updatedAt: new Date() },
      });
    } catch (err) {
      const attempts = job.attempts + 1;
      const message = String(err instanceof Error ? err.message : err).slice(0, 500);
      if (attempts >= 3) {
        await this.prisma.job.update({
          where: { id: job.id },
          data: { status: 'FAILED', attempts, lastError: message, lockedBy: null, updatedAt: new Date() },
        });
      } else {
        await this.prisma.job.update({
          where: { id: job.id },
          data: {
            status: 'QUEUED',
            attempts,
            lastError: message,
            lockedBy: null,
            runAfter: new Date(Date.now() + 5 * 60_000),
            updatedAt: new Date(),
          },
        });
      }
    }
  }
}
