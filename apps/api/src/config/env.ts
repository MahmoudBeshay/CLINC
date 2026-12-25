import { z } from 'zod';

/**
 * Environment is validated at boot. The app refuses to start with a bad env —
 * no half-configured production processes.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),

  DATABASE_URL: z.string().url().or(z.string().startsWith('postgresql://')),

  JWT_ACCESS_SECRET: z.string().min(32, 'access secret must be >= 32 chars'),
  JWT_REFRESH_SECRET: z.string().min(32, 'refresh secret must be >= 32 chars'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(7),

  WEB_URL: z.string().url().default('http://localhost:3000'),

  // Object storage (used from Phase 1 chat/files; configured now so prod parity holds)
  S3_ENDPOINT: z.string().optional(),
  // Optional browser-reachable host for presigned URLs (defaults to S3_ENDPOINT
  // when unset). CI: api talks to http://minio:9000, browsers reach
  // http://localhost:9000 — see .github/workflows/ci.yml verify job.
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('auto'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_BUCKET: z.string().default('cms-files'),

  // SMS gateway (Phase 1). "none" = in-process no-op provider (dev/test default).
  SMS_PROVIDER: z.enum(['none', 'twilio', 'unifonic']).default('none'),
  SMS_SID: z.string().optional(),
  SMS_TOKEN: z.string().optional(),
  SMS_FROM: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;
