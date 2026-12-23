import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

/**
 * Build the OpenAPI document from the running app and serve it publicly as
 * JSON at /api/v1/openapi.json (ADR-0004, docs/04, docs/09). JSON-only — no
 * Swagger UI, no extra surface. ZAP (Task 8) and the CI "OpenAPI spec diff"
 * artifact rely on this endpoint being public and stable.
 *
 * Served via the raw HTTP adapter with the full prefix baked in: the global
 * prefix ('api/v1') applies to Nest controllers, not to adapter-registered
 * routes.
 */
export async function setupOpenApi(app: INestApplication): Promise<void> {
  const config = new DocumentBuilder()
    .setTitle('CMS API')
    .setDescription('Clinic Management System API (fake/synthetic data only)')
    .setVersion('1.0')
    .addBearerAuth({ type: 'http' }, 'bearer')
    .addSecurityRequirements('bearer')
    .build();
  const document = SwaggerModule.createDocument(app, config);
  app.getHttpAdapter().get('/api/v1/openapi.json', (req, res) => {
    res.json(document);
  });
}
