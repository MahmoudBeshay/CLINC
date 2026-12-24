import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from '../../src/app.module';
import { envSchema } from '../../src/config/env';
import request from 'supertest';
import { PrismaService } from '../../src/prisma/prisma.service';
import { setupOpenApi } from '../../src/openapi';

/**
 * Boots the full AppModule against cms_test.
 * Note: pino-http is not added here (main.ts-only), so tests stay quiet.
 */
export async function createTestApp(): Promise<{ app: INestApplication; prisma: PrismaService }> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  // Mirror main.ts: ADR-0007 — the chat WebSocket gateway (Task 10) shares the
  // app's process/port, so the ws adapter must be set before init().
  app.useWebSocketAdapter(new WsAdapter(app));
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })
  );
  // Mirror main.ts: the browser portal is cross-origin.
  const webUrl = envSchema.parse(process.env).WEB_URL;
  app.enableCors({
    origin: (origin: string | undefined, cb: (e: Error | null, o?: string | boolean) => void) =>
      cb(null, origin === webUrl),
  });
  // Mirror main.ts: the OpenAPI spec is public (tests may assert on it).
  // Must be registered before init(): Nest installs a not-found middleware
  // during init that would shadow any route registered afterwards.
  await setupOpenApi(app);
  await app.init();
  const prisma = app.get(PrismaService);
  return { app, prisma };
}

export { request };
