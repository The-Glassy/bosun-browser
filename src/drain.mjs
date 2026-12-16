import fs from 'node:fs';
import net from 'node:net';

export const DRAIN_ERROR = 'Bosun is draining for an update; try again in a minute.';
export const ACTIVITY_KINDS = ['agent', 'meeting', 'handoff', 'keepalive'];

// Workers ask the gateway to stat the flag. The socket exposes just one bit and
// keeps the flag's parent directory outside the worker's mounts.
export function drainRequested({ drainFile, drainSocket }) {
  if (drainSocket) {
    return new Promise((resolve) => {
      const socket = net.createConnection(drainSocket);
      socket.setTimeout(1000, () => socket.destroy());
      socket.once('data', (data) => { resolve(data.toString() !== '0'); socket.destroy(); });
      socket.on('error', () => socket.destroy());
      socket.once('close', () => resolve(true));
    });
  }
  if (!drainFile) return false;
  try { fs.statSync(drainFile); return true; }
  catch (error) { return error.code !== 'ENOENT' && error.code !== 'ENOTDIR'; }
}

const pendingChecks = new WeakMap(); // worker config -> gateway admission replies in flight

export function checkAdmission(cfg, accept) {
  const decide = (draining) => {
    if (draining) return false;
    accept();
    return true;
  };
  const draining = drainRequested(cfg);
  if (typeof draining === 'boolean') return decide(draining);
  if (!pendingChecks.has(cfg)) pendingChecks.set(cfg, new Set());
  const pending = pendingChecks.get(cfg);
  const check = draining.then(decide);
  pending.add(check);
  const clear = () => pending.delete(check);
  check.then(clear, clear);
  return check;
}

export async function assertAdmission(cfg, accept) {
  if (!(await checkAdmission(cfg, accept))) throw new Error(DRAIN_ERROR);
}

export async function settleAdmissionChecks(cfg) {
  // A reply sent just before the flag was touched can still be in transit.
  // Publish accepted work in the live maps before the worker takes its snapshot.
  await Promise.allSettled(pendingChecks.get(cfg) ?? []);
}

export async function startDrainRelay(cfg, socketPath) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.end(drainRequested(cfg) ? '1' : '0');
    socket.destroySoon();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve(); });
  });
  return () => new Promise((resolve) => server.close(resolve));
}
