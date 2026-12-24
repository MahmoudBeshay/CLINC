// DAST gate proof fixture (infra/zap, Task 8 Fix round 1).
//
// Tiny Node HTTP server used to prove the ZAP gate's verdicts without the dev
// stack (see infra/zap/README.md, "Gate proofs (fixture server)"):
//   node infra/zap/fixture-server.mjs          green: full security headers
//   node infra/zap/fixture-server.mjs --red    red: omits X-Content-Type-Options
//                                               (rule 10021 — NOT baselined -> gate must exit 1)
//
// It answers the token-mint endpoints the gate runs against DAST_TARGET before
// scanning, serves a minimal OpenAPI spec so the openapi-driven API plans have
// a URL to active-scan, and serves a fixed HTML surface for the web spider.
// Every response carries the same security headers as the fixed dev stack
// (CSP with unsafe-inline so rule 10055 fires and matches the Baseline entry).
// No credentials, no PHI — pure gate-test fixture.
import http from 'node:http';

const port = Number(process.env.FIXTURE_PORT ?? 3999);
const red = process.argv.includes('--red');

// Mirrors the fixed dev stack's CSP (apps/web next.config.ts): the
// unsafe-inline directives are what rule 10055 reports (baselined).
const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; form-action 'self'";

const OPENAPI_SPEC = {
  openapi: '3.0.3',
  info: { title: 'DAST Fixture API', version: '0.0.1' },
  paths: {
    '/api/v1/ping': {
      get: {
        responses: { 200: { description: 'pong' } },
      },
    },
  },
};

function respond(req, res, status, contentType, body) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
  // The single deliberate delta in --red mode: rule 10021
  // (X-Content-Type-Options Header Missing) is passive and NOT baselined.
  if (!red) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  res.writeHead(status);
  res.end(body);
  console.log(`fixture${red ? ' [red]' : ''}: ${req.method} ${req.url} -> ${status}`);
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  // Drain POST bodies so keep-alive connections never hang.
  req.resume();

  if (req.method === 'POST' && url === '/api/v1/auth/staff/login') {
    return respond(req, res, 200, 'application/json', JSON.stringify({ accessToken: 'fixture-staff-token' }));
  }
  if (req.method === 'POST' && url === '/api/v1/auth/patient/otp/request') {
    return respond(req, res, 200, 'application/json', JSON.stringify({ message: 'otp requested' }));
  }
  if (req.method === 'POST' && url === '/api/v1/auth/patient/otp/verify') {
    return respond(req, res, 200, 'application/json', JSON.stringify({ data: { access: 'fixture-patient-token' } }));
  }
  if (req.method === 'GET' && url === '/api/v1/openapi.json') {
    return respond(req, res, 200, 'application/json', JSON.stringify(OPENAPI_SPEC, null, 2));
  }
  if (req.method === 'GET' && url === '/api/v1/ping') {
    return respond(req, res, 200, 'application/json', JSON.stringify({ ping: 'pong' }));
  }
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    return respond(
      req,
      res,
      200,
      'text/html; charset=utf-8',
      '<!doctype html><html><head><title>DAST Fixture</title></head><body><p>fixture</p></body></html>'
    );
  }
  return respond(req, res, 404, 'application/json', JSON.stringify({ message: 'not found' }));
});

server.listen(port, () => {
  console.log(`fixture${red ? ' [red]' : ''} listening on :${port}`);
});
