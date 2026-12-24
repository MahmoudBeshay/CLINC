import { describe, it, expect } from 'vitest';
import { MAX_UPLOAD_BYTES, UPLOAD_CONTENT_TYPES } from '@cms/shared';
import { buildObjectStorage, isChatFileKey, storageKeyFor, validateUpload } from './storage';
import type { Env } from '../config/env';

describe('storage (S3 presigned provider + none fallback)', () => {
  it('validateUpload: allowlisted types pass; others throw 415 upload_type_not_allowed', () => {
    expect(() => validateUpload('application/pdf', 10)).not.toThrow();
    expect(() => validateUpload('image/png', 10)).not.toThrow();
    expect(() => validateUpload('text/html', 10)).toThrow(/upload_type_not_allowed/);
  });
  it('validateUpload: > MAX_UPLOAD_BYTES throws 413 upload_too_large', () => {
    expect(() => validateUpload('application/pdf', MAX_UPLOAD_BYTES + 1)).toThrow(/upload_too_large/);
  });
  it('validateUpload: negative bytes throws 400 validation_failed (defense in depth; the DTO @Min(1) already blocks this)', () => {
    expect(() => validateUpload('application/pdf', -1)).toThrow(/validation_failed/);
  });
  it('storageKeyFor: returns chat/{userId}/{uuid}.{ext} matching isChatFileKey', () => {
    for (const ct of UPLOAD_CONTENT_TYPES as readonly string[]) {
      const key = storageKeyFor('u-1', ct);
      expect(key.startsWith('chat/u-1/')).toBe(true);
      expect(isChatFileKey(key)).toBe(true);
    }
    expect(isChatFileKey('../etc/passwd')).toBe(false);
    expect(isChatFileKey('chat/u-1/abc.exe')).toBe(false);
    expect(isChatFileKey('other/u-1/abc.pdf')).toBe(false);
  });
  it('buildObjectStorage: no S3_ENDPOINT -> available false, presign rejects', async () => {
    const s = buildObjectStorage({ S3_ENDPOINT: undefined } as unknown as Env);
    expect(s.available).toBe(false);
    await expect(s.presignPut('chat/u/1.pdf', 'application/pdf')).rejects.toThrow(/storage_unavailable/);
  });

  it('presignPut: rewrites the URL host to S3_PUBLIC_ENDPOINT when set (CI storage profile)', async () => {
    // CI topology: the api talks to MinIO by service name, browsers (the
    // runner) reach the port-mapped localhost:9000 — presigned URLs must
    // carry the browser-reachable host. Dummy credentials are pinned: without
    // them the SDK falls back to the ambient credential chain (a CI runner
    // has none — CredentialsProviderError; a dev machine may have ~/.aws).
    const s = buildObjectStorage({
      S3_ENDPOINT: 'http://minio:9000',
      S3_REGION: 'us-east-1',
      S3_BUCKET: 'cms-files',
      S3_PUBLIC_ENDPOINT: 'http://localhost:9000',
      S3_ACCESS_KEY: 'test-access-key',
      S3_SECRET_KEY: 'test-secret-key',
    } as unknown as Env);
    expect(s.available).toBe(true);
    const url = await s.presignPut('chat/u/1.pdf', 'application/pdf');
    expect(url.startsWith('http://localhost:9000/')).toBe(true);
    expect(url).not.toContain('minio');
  });

  it('presignGet: keeps the S3_ENDPOINT host when S3_PUBLIC_ENDPOINT is unset (dev parity)', async () => {
    const s = buildObjectStorage({
      S3_ENDPOINT: 'http://localhost:9000',
      S3_REGION: 'us-east-1',
      S3_BUCKET: 'cms-files',
      S3_ACCESS_KEY: 'test-access-key',
      S3_SECRET_KEY: 'test-secret-key',
    } as unknown as Env);
    const url = await s.presignGet('chat/u/1.pdf');
    expect(url.startsWith('http://localhost:9000/')).toBe(true);
  });
});
