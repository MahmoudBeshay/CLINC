import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';

/**
 * CORS (WEB_URL): the browser portal (web on :3000) calls the API (:3001)
 * cross-origin — without this the portal can't work from a browser at all.
 * Only the configured WEB_URL origin is allowed.
 */
describe('CORS', () => {
  let app: INestApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows the configured WEB_URL origin', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/branches')
      .set('Origin', 'http://localhost:3000');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
  });

  it('pre-flight from the configured origin is answered', async () => {
    const res = await Request(app.getHttpServer())
      .options('/api/v1/appointments')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
  });

  it('does not allow any other origin', async () => {
    const res = await Request(app.getHttpServer())
      .get('/api/v1/branches')
      .set('Origin', 'http://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
