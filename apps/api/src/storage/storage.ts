import { randomUUID } from 'node:crypto';
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode, MAX_UPLOAD_BYTES, UPLOAD_CONTENT_TYPES } from '@cms/shared';
import type { Env } from '../config/env';

/** DI token for the object-storage provider (ADR-0008). */
export const STORAGE = Symbol('STORAGE');

export interface ObjectStorage {
  readonly available: boolean;
  presignPut(key: string, contentType: string): Promise<string>;
  presignGet(key: string): Promise<string>;
  /** Ensure the bucket exists (S3: headBucket -> createBucket on 404; none: no-op). */
  init(): Promise<void>;
}

export const PRESIGN_TTL_SECONDS = 300;

/**
 * Domain error in the docs/06-api-design.md shape `{ error: { code, message } }`.
 * The thrown Error's own message carries the code so unit tests can match it;
 * the HTTP body is `response` and is unaffected.
 */
export function domainError(code: string, message: string, status: HttpStatus): HttpException {
  const e = new HttpException({ error: { code, message } }, status);
  e.message = `${code}: ${message}`;
  return e;
}

const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/**
 * Reject uploads outside the allowlist/size cap before any network or
 * persistence work. Statuses per docs/06-api-design.md (415/413).
 */
export function validateUpload(contentType: string, bytes: number): void {
  if (!(UPLOAD_CONTENT_TYPES as readonly string[]).includes(contentType)) {
    throw domainError(
      ErrorCode.UploadTypeNotAllowed,
      `Content type '${contentType}' is not allowed`,
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    );
  }
  if (bytes > MAX_UPLOAD_BYTES) {
    throw domainError(
      ErrorCode.UploadTooLarge,
      `Upload exceeds ${MAX_UPLOAD_BYTES} bytes`,
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }
  // Defense in depth: ChatFileDto.bytes is already @IsNumber + @Min(1) at the
  // boundary (REST and WS); this guards the pure function itself.
  if (bytes < 0) {
    throw domainError(
      ErrorCode.ValidationFailed,
      'Upload size must be a positive number of bytes',
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * Object key for a chat file: `chat/{userId}/{uuid}.{ext}`. The uuid makes keys
 * unguessable; the shape is re-checked by isChatFileKey at message send.
 */
export function storageKeyFor(userId: string, contentType: string): string {
  const ext = EXT_BY_CONTENT_TYPE[contentType];
  if (!ext) {
    throw domainError(
      ErrorCode.UploadTypeNotAllowed,
      `Content type '${contentType}' is not allowed`,
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    );
  }
  return `chat/${userId}/${randomUUID()}.${ext}`;
}

/** Strict shape check for chat-file keys (used at message send, not only at upload). */
export function isChatFileKey(key: string): boolean {
  return /^chat\/[^/]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|png|jpg|webp)$/.test(
    key,
  );
}

/** S3-compatible provider (MinIO in dev, R2 in prod). Path-style: works for both. */
export class S3ObjectStorage implements ObjectStorage {
  readonly available = true;
  private readonly client: S3Client;
  /**
   * Mints presigned URLs. SigV4 signs the Host header, so a URL signed
   * against one host does not verify against another (post-signing string
   * rewrites would 403). When S3_PUBLIC_ENDPOINT is set (CI: api talks to
   * http://minio:9000 inside the compose network, the runner's browser
   * reaches the port-mapped http://localhost:9000), presigns are minted
   * with that browser-reachable client from the start; bucket init and all
   * other operations keep using the S3_ENDPOINT client.
   */
  private readonly presignClient: S3Client;

  constructor(private readonly env: Env) {
    this.client = this.makeClient(env.S3_ENDPOINT);
    this.presignClient = env.S3_PUBLIC_ENDPOINT ? this.makeClient(env.S3_PUBLIC_ENDPOINT) : this.client;
  }

  private makeClient(endpoint: string | undefined): S3Client {
    return new S3Client({
      endpoint,
      region: this.env.S3_REGION,
      forcePathStyle: true,
      credentials:
        this.env.S3_ACCESS_KEY && this.env.S3_SECRET_KEY
          ? { accessKeyId: this.env.S3_ACCESS_KEY, secretAccessKey: this.env.S3_SECRET_KEY }
          : undefined,
    });
  }

  async init(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.env.S3_BUCKET }));
    } catch (e) {
      if (e instanceof S3ServiceException && e.name === 'NotFound') {
        await this.client.send(new CreateBucketCommand({ Bucket: this.env.S3_BUCKET }));
      } else {
        throw e;
      }
    }
  }

  async presignPut(key: string, contentType: string): Promise<string> {
    return getSignedUrl(
      this.presignClient,
      new PutObjectCommand({ Bucket: this.env.S3_BUCKET, Key: key, ContentType: contentType }),
      { expiresIn: PRESIGN_TTL_SECONDS },
    );
  }

  async presignGet(key: string): Promise<string> {
    return getSignedUrl(
      this.presignClient,
      new GetObjectCommand({ Bucket: this.env.S3_BUCKET, Key: key }),
      { expiresIn: PRESIGN_TTL_SECONDS },
    );
  }
}

/** No S3_ENDPOINT configured (dev/test default): every presign rejects 503. */
export class NoneObjectStorage implements ObjectStorage {
  readonly available = false;

  async init(): Promise<void> {
    // nothing to initialize
  }

  private unavailable(): Promise<never> {
    return Promise.reject(
      domainError(
        ErrorCode.StorageUnavailable,
        'Object storage is not configured (set S3_ENDPOINT)',
        HttpStatus.SERVICE_UNAVAILABLE,
      ),
    );
  }

  async presignPut(): Promise<string> {
    return this.unavailable();
  }

  async presignGet(): Promise<string> {
    return this.unavailable();
  }
}

/** S3 provider when S3_ENDPOINT is set, none fallback otherwise. */
export function buildObjectStorage(env: Env): ObjectStorage {
  if (env.S3_ENDPOINT) return new S3ObjectStorage(env);
  return new NoneObjectStorage();
}
