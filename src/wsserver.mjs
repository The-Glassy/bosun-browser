// MCP over WebSocket: authenticate in the HTTP upgrade (before any WebSocket or MCP server exists), one MCP server
// per connection, the connection is the owner of the sessions it opens (closed again when it disconnects). The same
// port takes the one-time upload and secret PUTs (uploads.mjs, secrets.mjs) and download GETs (downloads.mjs), so a
// tenant reaches them wherever it reaches MCP.
import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { createAuthenticator, policyOf, tokenFromRequest } from './auth.mjs';
import { buildServer } from './tools.mjs';
import { Secrets } from './secrets.mjs';
import { ACTIVITY_KINDS, drainRequested, settleAdmissionChecks } from './drain.mjs';

const MAX_PAYLOAD = 2 * 1024 * 1024; // a 1 MiB file as base64 (upload_create content_base64) fits
const HEARTBEAT_MS = 30_000;
const MAX_OPEN_REQUESTS = 64; // requests (of any method) received and not yet answered
const MAX_BUFFERED = 8 * 1024 * 1024; // bytes queued to a client that doesn't read

// MCP Transport over a ws socket. send() settles from the socket's write callback and rejects on a closed socket.
// A client that keeps too many requests open or stops reading its responses is disconnected.
export class WsTransport {
  constructor(ws, { maxOpenRequests = MAX_OPEN_REQUESTS, maxBuffered = MAX_BUFFERED } = {}) {
    this.ws = ws;
    this.closed = false;
    this.open = 0;
    this.maxOpenRequests = maxOpenRequests;
    this.maxBuffered = maxBuffered;
    ws.on('message', (d) => {
      let msg;
      try { msg = JSON.parse(d); } catch (e) { this.onerror?.(e); return; }
      if (msg && typeof msg.method === 'string' && msg.id !== undefined && ++this.open > this.maxOpenRequests) {
        this.onerror?.(new Error('too many open requests'));
        return this.ws.terminate();
      }
      if (msg?.method === 'notifications/cancelled') this.open = Math.max(0, this.open - 1); // no response follows
      this.onmessage?.(msg);
    });
    ws.on('error', (e) => this.onerror?.(e));
    ws.on('close', () => this.fireClose());
  }
  async start() {}
  send(msg) {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) return reject(new Error('websocket is not open'));
      if (msg && msg.id !== undefined && ('result' in msg || 'error' in msg)) this.open = Math.max(0, this.open - 1);
      if (this.ws.bufferedAmount > this.maxBuffered) {
        this.ws.terminate();
        return reject(new Error('client is not reading; disconnected'));
      }
      this.ws.send(JSON.stringify(msg), (e) => (e ? reject(e) : resolve()));
    });
  }
  async close() { try { this.ws.close(); } catch {} this.fireClose(); }
  fireClose() { if (this.closed) return; this.closed = true; this.onclose?.(); }
}

function reject(sock, code, text) {
  try { sock.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
  sock.destroy();
}

export async function startWsServer({ cfg, manager, socketPath, connect, routeHttp }) {
  const { host, port, maxConnections, allowedOrigins, allowNoToken } = cfg.ws ?? { maxConnections: 1, allowedOrigins: [], allowNoToken: false };
  const auth = createAuthenticator(cfg.tokens);
  const metricsAuth = createAuthenticator(cfg.metricsToken ? [{ tenant: 'metrics', token: cfg.metricsToken }] : []);
  const conns = new Set();
  let seq = 0;

  const uploads = manager.uploads, downloads = manager.downloads, secrets = manager.secrets;
  const authTenant = (req) => {
    if (!req.headers.authorization) return null;
    return (allowNoToken ? 'default' : auth(tokenFromRequest(req, new URLSearchParams()))) || false;
  };
  const srv = http.createServer(async (req, res) => {
    try {
      const [pathname] = req.url.split('?');
      if (socketPath && req.method === 'GET' && pathname === '/internal/activity') {
        await settleAdmissionChecks(cfg);
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manager.activity()));
      }
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/health/exits')) {
        const report = pathname === '/health' ? await manager.health() : { exits: await manager.exitHealth() };
        res.writeHead(report.ok === false ? 503 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(report));
      }
      if (req.method === 'GET' && pathname === '/metrics') {
        const bearer = tokenFromRequest(req, new URLSearchParams());
        if (cfg.metricsToken && !metricsAuth(bearer)) {
          res.writeHead(401, { 'www-authenticate': 'Bearer', 'cache-control': 'no-store' });
          return res.end();
        }
        const exits = await manager.exitHealth();
        const draining = await drainRequested(cfg);
        let activity;
        try { activity = await manager.activity(); }
        catch { return res.writeHead(503, { 'cache-control': 'no-store' }).end(); }
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
        return res.end([
          '# HELP bosun_exit_up Whether the named egress exit passed its last probe.',
          '# TYPE bosun_exit_up gauge',
          ...exits.map(({ name, ok }) => `bosun_exit_up{name="${name}"} ${Number(ok)}`),
          '# HELP bosun_draining Whether Bosun is draining for an update.',
          '# TYPE bosun_draining gauge',
          `bosun_draining ${Number(draining)}`,
          '# HELP bosun_sessions_active Active Bosun work by kind.',
          '# TYPE bosun_sessions_active gauge',
          ...ACTIVITY_KINDS.map((kind) => `bosun_sessions_active{kind="${kind}"} ${activity[kind]}`),
          '',
        ].join('\n'));
      }
      if (routeHttp && await routeHttp(req, res, authTenant(req))) return;
      // Checked without a tick in between: an upload's body must reach its handler before Node buffers more of it.
      if (secrets && Secrets.owns(req) && await secrets.handle(req, res, { authTenant, policyOf: (t) => policyOf(cfg, t) })) return;
      if (uploads && await uploads.handle(req, res, { authTenant, policyOf: (t) => policyOf(cfg, t) })) return;
      if (downloads && await downloads.handle(req, res, { authTenant })) return;
      if (manager.meetings && await manager.meetings.links.handle(req, res, { authTenant })) return;
    } catch {
      return res.destroy();
    }
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('WebSocket only');
  });
  // An upload may take longer than Node's 5-minute request limit; uploads.mjs bounds each PUT itself (idle, total).
  srv.requestTimeout = 0;
  // Expect: 100-continue is answered by uploads.mjs once the size and credentials are checked, not by Node at once.
  srv.on('checkContinue', (req, res) => srv.emit('request', req, res));
  srv.on('clientError', (_e, sock) => sock.destroy());
  srv.on('error', (e) => console.error(`bosun ws: ${e.message}`));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  wss.on('error', () => {});

  srv.on('upgrade', (req, sock, head) => {
    sock.on('error', () => {});
    try {
      const [, q = ''] = String(req.url).split('?');
      const query = new URLSearchParams(q);
      // Browsers always send Origin; other clients don't. A browser page may only connect from an allowed origin.
      if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return reject(sock, 403, 'Forbidden');
      const tenant = allowNoToken ? 'default' : auth(tokenFromRequest(req, query));
      if (!tenant) return reject(sock, 401, 'Unauthorized');
      if (conns.size >= maxConnections) return reject(sock, 503, 'Service Unavailable');
      wss.handleUpgrade(req, sock, head, (ws) => onConnection(ws, tenant, uploadBase(req)));
    } catch {
      reject(sock, 400, 'Bad Request');
    }
  });

  // Where this client reaches the port (upload and download URLs): UPLOAD_BASE_URL, else the Host it connected with (a tenant behind a proxy
  // device knows the port by its own address). Only ever shown to that same client.
  const uploadBase = (req) => {
    if (socketPath) return req.headers['x-bosun-client-base'] || null;
    if (cfg.uploadBaseUrl) return cfg.uploadBaseUrl;
    const h = String(req.headers.host || '');
    return /^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/.test(h) ? `http://${h}` : null;
  };

  function onConnection(ws, tenant, base) {
    ws.on('error', () => {});
    conns.add(ws);
    const owner = `c${++seq}-${crypto.randomBytes(4).toString('hex')}`;
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const hb = setInterval(() => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch {} }, HEARTBEAT_MS);
    hb.unref();
    const transport = new WsTransport(ws);
    ws.once('close', () => { clearInterval(hb); conns.delete(ws); });
    if (connect) {
      connect(transport, tenant, base).catch(() => ws.terminate());
      return;
    }
    const server = buildServer({ manager, owner, tenant, cfg, policy: policyOf(cfg, tenant), conn: { inflight: 0 },
      uploadBase: base, artifactPrefix: cfg.artifactPrefix });

    ws.on('close', () => {
      manager.disposeOwner(owner).catch(() => {}); // lease ends with the connection
      server.close().catch(() => {});
    });
    server.connect(transport).catch(() => ws.terminate());
  }

  await new Promise((resolve, rej) => { srv.once('error', rej); srv.listen(socketPath ? { path: socketPath } : { port, host }, () => { srv.off('error', rej); resolve(); }); });

  return {
    port: srv.address().port,
    connections: conns,
    async close() {
      for (const ws of conns) ws.terminate();
      await new Promise((r) => { srv.close(() => r()); srv.closeAllConnections?.(); });
    },
  };
}
