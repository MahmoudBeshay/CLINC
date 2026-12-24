/**
 * Manual-run-only forward proxy (no-op in CI — see playwright.config.ts).
 *
 * Why a proxy instead of request interception: Playwright route handlers
 * cannot relay a WebSocket 101 Switching Protocols handshake — with any
 * route registered, the chat WS (ws://<api>/api/v1/ws) dies with close 1006
 * and the whole real-time half of the chat loop is untestable in manual
 * runs. A real forward proxy can: CONNECT requests are piped as raw TCP
 * (the WS handshake rides inside the tunnel; WS needs no origin rewriting —
 * its auth is the Sec-WebSocket-Protocol subprotocol).
 *
 * The two manual-run quirks the old route-based bridge handled are applied
 * here, on plain HTTP requests only (docs: local-origin-bridge.ts history):
 * 1. CSP: dev-mode `next dev` bundles react-refresh, which needs eval(); the
 *    app's production CSP blocks it, killing hydration. Web-origin responses
 *    get 'unsafe-eval' added to script-src.
 * 2. CORS: the API allows exactly one origin (its WEB_URL env,
 *    http://localhost:3000). A browser on another port is rejected. Requests
 *    to the API origin carry that origin; the response's
 *    access-control-allow-origin is rewritten back to the page origin.
 */
import http from 'node:http';
import net from 'node:net';

export interface ManualProxy {
  /** e.g. http://127.0.0.1:3998 — pass to Playwright `use.proxy.server`. */
  url: string;
  /** Resolves once the socket is accepting (globalSetup awaits it). */
  ready: Promise<void>;
  close(): Promise<void>;
}

/** Fixed port for manual-run tooling; a collision is a clear error, not a hang. */
const MANUAL_PROXY_PORT = 3998;

/** Static proxy URL referenced by `use.proxy` in playwright.config.ts. */
export const MANUAL_PROXY_URL = `http://127.0.0.1:${MANUAL_PROXY_PORT}`;

export interface ManualProxyOptions {
  /** Origin of the API under test, e.g. http://localhost:3003 (from API_URL). */
  apiOrigin: string;
  /** Origin the API's CORS filter expects (its WEB_URL env). */
  apiWebOrigin: string;
  /** Origin of the page under test, e.g. http://localhost:3002 (from E2E_BASE_URL). */
  pageOrigin: string;
}

/**
 * Start the manual-run proxy on 127.0.0.1:<MANUAL_PROXY_PORT>.
 * Synchronous return (Playwright config files must export a plain object in
 * this version — no async config); the socket binds asynchronously, so
 * globalSetup must await `ready` before any test runs.
 * No dependencies; dies with the runner process (manual-run tooling only,
 * never used in CI).
 */
export function startManualProxy(opts: ManualProxyOptions): ManualProxy {
  let readyResolve: () => void = () => {};
  let readyReject: (e: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const server = http.createServer((clientReq, clientRes) => {
      let target: URL;
      try {
        // Browsers send absolute-form requests through an HTTP proxy.
        target = new URL(clientReq.url ?? '', clientReq.headers.host);
      } catch {
        clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
        clientRes.end('bad request line');
        return;
      }
      const headers: Record<string, string | string[] | undefined> = { ...clientReq.headers };
      delete headers['proxy-connection'];
      headers.host = target.host;
      if (target.origin === opts.apiOrigin) {
        // Quirk 2: present the origin the API's CORS filter allows.
        headers.origin = opts.apiWebOrigin;
      }
      const upstream = http.request(
        {
          protocol: target.protocol,
          host: target.hostname,
          port: target.port || (target.protocol === 'https:' ? '443' : '80'),
          method: clientReq.method,
          path: target.pathname + target.search,
          headers,
        },
        (upstreamRes) => {
          const out: Record<string, string | string[] | undefined> = { ...upstreamRes.headers };
          if (target.origin === opts.apiOrigin && out['access-control-allow-origin']) {
            // Quirk 2 (return leg): hand the response back to the real
            // page origin so the browser's CORS check passes.
            out['access-control-allow-origin'] = opts.pageOrigin;
          }
          if (target.origin === opts.pageOrigin && out['content-security-policy']) {
            // Quirk 1: dev-mode builds need eval for react-refresh.
            out['content-security-policy'] = (out['content-security-policy'] as string).replace(
              "script-src 'self' 'unsafe-inline'",
              "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
            );
          }
          clientRes.writeHead(upstreamRes.statusCode ?? 502, out);
          upstreamRes.pipe(clientRes);
        }
      );
      upstream.on('error', (err: Error) => {
        if (!clientRes.headersSent) clientRes.writeHead(502);
        clientRes.end(`proxy upstream error: ${err.message}`);
      });
      clientReq.pipe(upstream);
    });

    // CONNECT: raw TCP tunnel. This is how the chat WS reaches the API
    // (the browser proxies ws:// via CONNECT); nothing is inspectable or
    // rewriteable inside the tunnel by design — and nothing needs rewriting.
    server.on('connect', (req, clientSocket, head) => {
      const [host, port] = req.url.split(':');
      if (!host || !port) {
        clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const upstream = net.connect(Number(port), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    server.on('error', (err) => {
      readyReject(err instanceof Error ? err : new Error(String(err)));
      // A dead proxy with a running test suite is worse than a loud stop
      // (the real-time e2e would fail inscrutably without the bridge).
      // eslint-disable-next-line no-console
      console.error(`manual e2e proxy: ${String(err)} — free port ${MANUAL_PROXY_PORT} and re-run`);
      process.exit(1);
    });
    server.listen(MANUAL_PROXY_PORT, '127.0.0.1', () => readyResolve());
    // Must not keep the runner alive on its own: `--list` and similar modes
    // never run globalTeardown, and a bare listening socket would pin the
    // process (and the port) forever.
    server.unref();

    return {
      url: MANUAL_PROXY_URL,
      ready,
      close: () =>
        new Promise<void>((res) => {
          server.close(() => res());
          // Do not wait on open sockets: the runner process exits anyway.
          server.closeAllConnections?.();
        }),
    };
}
