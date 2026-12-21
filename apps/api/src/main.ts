import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { pinoHttp } from 'pino-http';
import pino from 'pino';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: false });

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

  const port = Number(process.env.PORT ?? 3001);
  await app.listen(port);
  Logger.log(`API listening on :${port}`, 'Bootstrap');
}

void bootstrap();
