import { Module } from '@nestjs/common';
import { envSchema } from '../config/env';
import { buildObjectStorage, STORAGE } from './storage';
import type { ObjectStorage } from './storage';

/**
 * Object storage (ADR-0008): S3-compatible presigned provider (MinIO in dev,
 * R2 in prod) with a none fallback when S3_ENDPOINT is unset. Provider choice
 * comes from env, same factory pattern as SMS_SENDER in notifications.
 */
@Module({
  providers: [
    {
      provide: STORAGE,
      useFactory: (): ObjectStorage => buildObjectStorage(envSchema.parse(process.env)),
    },
  ],
  exports: [STORAGE],
})
export class StorageModule {}
