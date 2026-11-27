// Service assembly: config -> live view, session manager, transports; idempotent bounded shutdown.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.mjs';
import { policyOf } from './auth.mjs';
import { createLiveView } from './liveview.mjs';
import { SessionManager } from './sessions.mjs';
import { startWsServer } from './wsserver.mjs';
import { buildServer, wall } from './tools.mjs';
import { Keepalive } from './keepalive.mjs';
import { EventBus } from './events.mjs';
import { Meetings } from './meetings/index.mjs';
import { Uploads } from './uploads.mjs';
import { Downloads } from './downloads.mjs';
import { Secrets } from './secrets.mjs';
import { SecretSettings } from './secret-settings.mjs';
import { Macros } from './macros.mjs';
import { startTenantService } from './tenant-sandbox.mjs';
import { SecretAudit, SecretGuard, SecretStores } from './stores/index.mjs';
import { connectSecretBroker } from './stores/broker.mjs';

export async function startService(cfg, { engines, keepalive: kaOpts = {}, meetings: mOpts = {}, wsSocket, liveSocket } = {}) {
  if (cfg.tenantSandbox && !wsSocket) return startTenantService(cfg);
  if (cfg.warnUnsafeShared) console.error('bosun: WARNING — multiple tenants share one process; enable isolation with BOSUN_TENANT_SANDBOX=on');
  let live = null;
  if (cfg.live) {
    live = createLiveView({ port: cfg.live.port, host: cfg.live.host, baseUrl: cfg.live.baseUrl, socketPath: liveSocket, ttlMs: cfg.handoffTtlMs });
    await live.listen();
  }
  const manager = new SessionManager(cfg, { live, engines });
  // The default engine (package and browser binary) must be installed; others are checked when a session asks.
  try {
    if (wsSocket) await manager.engines.checkLaunch(cfg.engine, cfg);
    else await manager.engines.check(cfg.engine, cfg);
  } catch (e) { await live?.close(); throw e; }
  const events = manager.events = new EventBus();
  let keepalive;
  try {
    keepalive = manager.keepalive = new Keepalive({ cfg, manager, wall, emit: (e) => events.needsHuman(e), onWatch: (e) => events.watchChanged(e), ...kaOpts });
    // FEATURES_MEETINGS=0 switches meetings off: no tools, no handlers, no recordings directory.
    if (cfg.features.meetings) manager.meetings = new Meetings({ cfg, manager, bus: events, ...mOpts });
    // FEATURES_UPLOADS=0: no upload tools, no PUT endpoint, no uploads directory.
    if (cfg.features.uploads) manager.uploads = new Uploads(cfg);
    // Browser downloads and saved secrets. Also wipes what an earlier process left.
    manager.downloads = new Downloads(cfg, { events });
    // Secrets to type (type with secret_id): in memory only, so a restart drops them.
    manager.secrets = new Secrets();
    manager.secretSettings = new SecretSettings(cfg);
    // Values a store handed out (or took in), scrubbed from what the tools return; and the stores themselves: in
    // this process, or (a sandboxed worker) behind the gateway's socket for this tenant. Neither exists unless
    // BOSUN_SECRET_STORES is set.
    manager.guard = new SecretGuard();
    if (cfg.secretBroker) {
      const client = await connectSecretBroker(cfg.secretBroker);
      manager.secretStores = { forTenant: () => client, close() {} };
    } else if (cfg.secretStores) {
      manager.secretStores = new SecretStores(cfg.secretStores, { audit: new SecretAudit(cfg.dataDir) });
    }
    // Macros: JSON files per tenant in the data volume.
    manager.macros = new Macros(cfg);
  } catch (e) { await live?.close(); throw e; }
  if (cfg.keepalive) keepalive.start();
  let ws;
  try {
    ws = cfg.ws || wsSocket ? await startWsServer({ cfg, manager, socketPath: wsSocket }) : null;
  } catch (e) {
    await Promise.allSettled([keepalive.stop(), manager.meetings?.stop(), live?.close()]);
    await manager.closeAll();
    manager.secrets?.close();
    manager.secretStores?.close();
    await Promise.allSettled([manager.uploads?.close(), manager.downloads?.close()]);
    throw e;
  }

  let closing = null;
  const shutdown = () => (closing ??= (async () => {
    // Stop admission first, then tear down handoffs and sessions (each close is deadline-bounded).
    manager.closing = true;
    await Promise.allSettled([keepalive.stop(), manager.meetings?.stop()]);
    await Promise.allSettled([ws?.close(), live?.close()]);
    await manager.closeAll();
    manager.secrets?.close();
    manager.secretStores?.close();
    manager.guard?.close();
    await Promise.allSettled([manager.uploads?.close(), manager.downloads?.close()]);
  })());
  return { cfg, live, manager, ws, keepalive, events, meetings: manager.meetings ?? null, uploads: manager.uploads ?? null, downloads: manager.downloads, secrets: manager.secrets, macros: manager.macros, shutdown };
}

// The one rejection from inside the browser driver that no caller can catch and that must not end the service:
// Playwright's Firefox driver (camoufox) asserts in FFPage._onWebSocketOpened when a worker opens a WebSocket. It
// belongs to one session's browser, so it is logged and the service keeps serving every other session. Everything
// else, including an error thrown by our own code inside a Playwright event, still ends the process.
const DRIVER_FRAME = /[\\/](?:playwright|patchright)-core[\\/]/;
export const isDriverRejection = (e) => {
  if (!(e instanceof Error) || e.message !== 'Assertion error') return false;
  // Whole lines, so an install path with parentheses in it cannot cut a frame short.
  const [, assertAt = '', caller = ''] = String(e.stack).split('\n');
  return /^\s+at assert \(.*\)$/.test(assertAt) && DRIVER_FRAME.test(assertAt)
    && /^\s+at FFPage\._onWebSocket\w+ \(.*\)$/.test(caller) && DRIVER_FRAME.test(caller);
};

// Installed once per process. Anything that is not that driver rejection ends the process, as Node does by default.
let guarded = false;
export function guardDriverRejections(log = (...a) => console.error(...a)) {
  if (guarded) return;
  guarded = true;
  process.on('unhandledRejection', (e) => {
    if (!isDriverRejection(e)) throw e;
    log(`bosun: browser driver error, ignored (Playwright Firefox driver, worker WebSocket): ${String(e.stack).split('\n').slice(0, 4).join(' | ')}`);
  });
}

export async function main(env = process.env) {
  const cfg = loadConfig(env);
  // ElevenLabs, OpenRouter and egress secrets live in cfg only: no browser or helper process inherits their environment values.
  if (env === process.env) {
    delete process.env.ELEVENLABS_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.BROWSER_EGRESS_PROXY;
    delete process.env.BROWSER_EGRESS_PROXIES;
    delete process.env.BOSUN_METRICS_TOKEN;
    // An env store took its values at loadConfig: no browser or helper inherits them.
    for (const k of cfg.secretStores?.envKeys ?? []) delete process.env[k];
  }
  guardDriverRejections();
  // Never silent: an unsandboxed browser is said out loud at every start.
  if (!cfg.chromiumSandbox && cfg.engine !== 'camoufox') {
    console.error('bosun: WARNING — CHROMIUM_SANDBOX=0: the browser runs without its own sandbox, so a renderer that is compromised by a page lands directly on this user');
  }
  // Node's own diagnostics print request bodies (NODE_DEBUG=stream): secrets are refused then, and said so here.
  if (process.env.NODE_DEBUG) console.error('bosun: WARNING — NODE_DEBUG is set: Node logs request bodies it reads, so secret_create and type with secret_id are refused');
  if (cfg.ttsWarning) console.error(`bosun: WARNING — ${cfg.ttsWarning}`);
  const svc = await startService(cfg);
  const exit = (code) => {
    const force = setTimeout(() => process.exit(1), 20_000);
    force.unref();
    svc.shutdown().then(() => process.exit(code), () => process.exit(1));
  };
  process.on('SIGINT', () => exit(0));
  process.on('SIGTERM', () => exit(0));

  if (svc.ws) {
    console.error(`bosun: MCP over WebSocket on ${cfg.ws.host}:${svc.ws.port}${cfg.ws.allowNoToken ? ' (NO AUTH — local development)' : ''}`);
  } else {
    process.stdin.on('close', () => exit(0));
    const stdio = new StdioServerTransport();
    if (svc.connectStdio) await svc.connectStdio(stdio, () => exit(1));
    else await buildServer({ manager: svc.manager, owner: 'stdio', tenant: 'default', cfg, policy: policyOf(cfg, 'default') }).connect(stdio);
  }
  if (svc.live) console.error(`bosun: live view on ${cfg.live.host}:${svc.live.port}`);
  return svc;
}
