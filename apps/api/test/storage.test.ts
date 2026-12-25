import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { createTestApp } from './helpers/test-app';
import { STORAGE, buildObjectStorage } from '../src/storage/storage';
import type { ObjectStorage } from '../src/storage/storage';
import { envSchema } from '../src/config/env';

/**
 * Object storage wiring (ADR-0008): the test environment configures no S3,
 * so the app must resolve the none fallback (available: false) from the DI
 * container. The 503 endpoint behavior lands with the upload endpoint (Task 9).
 */
describe('object storage provider wiring', () => {
  let app: INestApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  it('resolves the none fallback from the container when S3_ENDPOINT is unset', () => {
    const storage: ObjectStorage = app.get(STORAGE);
    expect(storage.available).toBe(false);
  });

  it('buildObjectStorage from the app env returns the same provider behavior', async () => {
    const fromContainer: ObjectStorage = app.get(STORAGE);
    const fromEnv = buildObjectStorage(envSchema.parse(process.env));
    expect(fromEnv.available).toBe(fromContainer.available);
    await expect(fromEnv.presignPut('chat/u/1.pdf', 'application/pdf')).rejects.toThrow(
      /storage_unavailable/,
    );
    await expect(fromEnv.presignGet('chat/u/1.pdf')).rejects.toThrow(/storage_unavailable/);
  });
});
