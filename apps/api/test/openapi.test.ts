import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';

/**
 * Public OpenAPI spec (ADR-0004, docs/04, docs/09): GET /api/v1/openapi.json
 * must be unauthenticated, JSON-only (no Swagger UI), and a real document of
 * the running app — ZAP (Task 8) and the CI "OpenAPI spec diff" artifact rely
 * on it being public, stable, and present.
 */
describe('openapi spec endpoint', () => {
  let app: INestApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves the OpenAPI document publicly (no auth) with the required shape', async () => {
    const res = await Request(app.getHttpServer()).get('/api/v1/openapi.json');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    const doc = res.body as {
      openapi: string;
      info: { title: string };
      security?: { bearer: unknown[] }[];
      components: { securitySchemes: Record<string, { type: string; scheme?: string }> };
      paths: Record<string, unknown>;
    };
    expect(String(doc.openapi)).toMatch(/^3\./);
    expect(doc.info.title).toBeTruthy();
    expect(doc.paths).toHaveProperty('/api/v1/auth/staff/login');
    expect(doc.paths).toHaveProperty('/api/v1/patients');
    // bearer-auth security scheme must be named 'bearer' (all staff routes are bearer-secured)
    expect(doc.components.securitySchemes).toBeTruthy();
    const schemes = Object.values(doc.components.securitySchemes);
    expect(schemes.some((s) => s.type === 'http' && s.scheme === 'bearer')).toBe(true);
    expect(doc.components.securitySchemes.bearer).toEqual(
      expect.objectContaining({ type: 'http', scheme: 'bearer' }),
    );
    // the scheme must be applied globally: document-level security applies to
    // every path per the OpenAPI spec (Nest/swagger does not repeat it per path)
    expect(doc.security).toContainEqual({ bearer: [] });
  });
});
