import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import type { Express, NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { envSchema } from './config/env';
import { pinoHttp } from 'pino-http';
import pino from 'pino';
import { setupOpenApi } from './openapi';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: false });

  // Security response headers (DAST gate, infra/zap/README.md):
  // - rule 10037: Express leaks "X-Powered-By: Express" — disable it.
  // - rule 10020: browsers must not sniff content types — nosniff on every response.
  const expressApp = app.getHttpAdapter().getInstance() as Express;
  expressApp.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  // Structured logs. PHI must never reach logs: pino redact paths are the enforcement point
  // (a test asserts this in later increments).
  const pinoLogger = pino({
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        '*.password',
        '*.otp',
        '*.nationalId',
        '*.phone',
      ],
      censor: '[REDACTED]',
    },
  });
  app.use(
    pinoHttp({ logger: pinoLogger, autoLogging: { ignore: (req) => req.url === '/api/v1/health' } })
  );

  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown keys
      forbidNonWhitelisted: true, // reject payloads with unknown keys
      transform: true,
    })
  );
  app.enableShutdownHooks();
  await setupOpenApi(app); // public GET /api/v1/openapi.json (ADR-0004 artifact)

  // Browser portal is cross-origin (web :3000 -> api :3001). Only the
  // configured WEB_URL origin is allowed; bearer auth needs no credentials.
  const webUrl = envSchema.parse(process.env).WEB_URL;
  app.enableCors({
    origin: (origin: string | undefined, cb: (e: Error | null, o?: string | boolean) => void) =>
      cb(null, origin === webUrl),
  });

  const port = Number(process.env.PORT ?? 3001);
  await app.listen(port);
  Logger.log(`API listening on :${port}`, 'Bootstrap');
}

void bootstrap();
