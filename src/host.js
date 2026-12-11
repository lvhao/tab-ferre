import { appendFileSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Archive } from './archive.js';
import { createAuthStore } from './auth/store.js';
import { home, hostSocketPath, packageVersion, protocolVersion, root } from './config.js';
import { codes, fail } from './errors.js';
import { createFrameDecoder, encodeFrame } from './framing.js';
import { lifecyclePolicy } from './lifecycle.js';
import { NativeBridge } from './native-bridge.js';
import { createRpc } from './rpc.js';
import { redactError, redactText } from './redact.js';
import { createSafety } from './safety.js';
import { buildId } from './runtime.js';
import { createWorkspace } from './workspace.js';
import { createWorkflow } from './workflow.js';
import { scheduleUpdates } from './update.js';

const logPath = join(home, 'host.log');
const ownerPattern = /^[a-zA-Z0-9_-]{20,100}$/;
const pipe = process.platform === 'win32';

// host.log is append-only and outlives the process, so every line goes through the shared
// redactor before it is written. Plain lines (listening, socket owner) pass through unchanged;
// an error message that quotes a page URL or a token=... value cannot.
function log(line) {
  try {
    appendFileSync(logPath, `${new Date().toISOString()} ${redactText(line)}\n`, { mode: 0o600 });
  } catch {}
}

// Chrome spawns this process and owns its lifetime: stdin is the native messaging channel,
// stdout is the only place protocol frames may be written. CLI and MCP clients attach to the
// same workspace over a user-only local socket.
export async function nativeHost({
  stdin = process.stdin, stdout = process.stdout, socketPath = hostSocketPath,
  origin = process.argv[3], now = () => Date.now(), exit = code => process.exit(code),
  handleSignals = true, autoUpdates = handleSignals
} = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const policy = lifecyclePolicy();
  const build = buildId();
  const archive = new Archive();
  let workspace;
  let stopped = false, pending = 0, ownsSocket = false, maintenance, stopUpdates;
  const clients = new Set();
  const sendNative = message => {
    try { stdout.write(encodeFrame(message)); }
    catch (error) { log(`native write failed: ${error.message}`); }
  };
  const bridge = new NativeBridge(event => workspace?.bridgeEvent(event), { timeoutMs: policy.commandMs, send: sendNative });
  const safety = createSafety({ now });
  // The vault is host-only: the extension never reads it and only sees one resolved value per
  // secret_fill command. Creating the store is lazy, so startup does not touch the keychain.
  const auth = createAuthStore({ now });
  workspace = createWorkspace({ archive, bridge, policy, now, home, safety, auth });
  const workflow = createWorkflow({ workspace, safety, now });
  // Retain run artifacts for seven days. Prune on host start as well as on every run write,
  // so an idle machine still drops expired artifacts without a new workflow.
  workflow.store.prune?.();
  const rpc = createRpc({ workspace, workflow });
  const status = () => ({
    online: true, ...workspace.status(), pid: process.pid, root, build,
    // The host's own version and protocol, so a client that is refused can still see what it
    // was talking to. `status` is the only action allowed across a protocol mismatch.
    hostVersion: packageVersion, hostProtocol: protocolVersion,
    node: process.execPath, transport: 'native', pending, maintenance: Boolean(reservation())
  });
  function reservation() {
    if (maintenance && maintenance.expires <= now()) maintenance = undefined;
    return maintenance;
  }

  const server = createServer(socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => {});
    const decode = createFrameDecoder(async message => {
      const id = message?.id;
      const started = now();
      const reply = body => { try { socket.write(encodeFrame({ id, ...body })); } catch {} };
      try {
        if (message.action === 'status') return reply({ value: status() });
        // Releases before negotiation was added sent no protocol; they are protocol 1, which a
        // protocol-2 host must refuse. Only `status` above crosses this gate.
        const protocol = message.protocol ?? 1;
        if (protocol !== protocolVersion) {
          const error = fail('Client and host protocols differ; ask the agent to update TabFerre', 503, codes.VERSION_MISMATCH);
          // Integers only: a missing protocol is the legacy 1 the gate compared against, and a
          // hostile value is reported as null rather than echoed as text.
          error.details = { expected: protocolVersion, received: Number.isInteger(protocol) ? protocol : null };
          throw error;
        }
        if (typeof message.owner !== 'string' || !ownerPattern.test(message.owner))
          throw fail('Missing client identity', 403, codes.FORBIDDEN);
        if (message.action === 'maintenance') {
          const args = message.args || {}, current = reservation();
          if (args.operation === 'begin') {
            const state = workspace.status();
            if (current || pending || state.activeSessions || state.busySessions || state.endingRounds)
              throw fail('Browser tasks are still active; update will be applied after all managed tabs finish', 409, codes.UPDATE_BUSY);
            maintenance = { token: randomUUID(), owner: message.owner, expires: now() + 300000 };
            return reply({ value: { token: maintenance.token } });
          }
          if (!current || current.owner !== message.owner || current.token !== args.token)
            throw fail('Invalid update reservation', 403, codes.FORBIDDEN);
          if (!['commit', 'abort'].includes(args.operation)) throw fail('Invalid maintenance operation');
          if (args.operation === 'abort') maintenance = undefined;
          reply({ value: { ok: true } });
          if (args.operation === 'commit') setTimeout(stop, 50);
          return;
        }
        if (reservation()) throw fail('TabFerre is applying an update; retry shortly', 409, codes.UPDATE_BUSY);
        pending++;
        try {
          const value = await rpc({
            action: message.action, session: message.session, args: message.args || {},
            owner: message.owner, started
          });
          reply({ value });
        } finally { pending--; }
      } catch (error) {
        // The last gate before an error crosses the socket: a page URL or a token in the
        // message must not reach the CLI. `code`/`status` stay the producer's values, and
        // `details` keeps its slot with opaque values redacted (safety fields survive).
        const safe = redactError(error, codes.ACTION_FAILED);
        reply({
          error: safe.error, code: safe.code, status: error?.status || 500,
          ...(error?.details ? { details: safe.details } : {}),
          ...(typeof safe.dispatched === 'boolean' ? { dispatched: safe.dispatched } : {}),
          ...(Number.isInteger(safe.attempt) ? { attempt: safe.attempt } : {}),
          ...(safe.retried === true ? { retried: true } : {})
        });
      }
    });
    socket.on('data', chunk => {
      try { decode(chunk); }
      catch (error) { log(`socket frame rejected: ${error.message}`); socket.destroy(); }
    });
  });

  const alive = path => new Promise(resolve => {
    const probe = connect(path);
    let done = false;
    const finish = value => { if (done) return; done = true; probe.destroy(); resolve(value); };
    probe.setTimeout(300, () => finish(false));
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });

  // A previous host may have left a socket behind. Probe it: a live peer owns the browser, a
  // dead one is removed and replaced.
  async function listen() {
    for (let attempt = 0; attempt < 40 && !stopped; attempt++) {
      try {
        await new Promise((resolve, reject) => {
          const failure = error => { server.off('listening', ready); reject(error); };
          const ready = () => { server.off('error', failure); resolve(); };
          server.once('error', failure);
          server.once('listening', ready);
          server.listen(socketPath);
        });
        if (!pipe) chmodSync(socketPath, 0o600);
        ownsSocket = true;
        return true;
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
        if (await alive(socketPath)) return false;
        if (!pipe) rmSync(socketPath, { force: true });
      }
      await wait(100);
    }
    return false;
  }

  let reaper;
  function stop() {
    if (stopped) return;
    stopped = true;
    stopUpdates?.();
    clearInterval(reaper);
    bridge.close();
    for (const socket of clients) socket.destroy();
    clients.clear();
    try { server.close(); } catch {}
    if (ownsSocket && !pipe) rmSync(socketPath, { force: true });
    ownsSocket = false;
    setTimeout(() => exit(0), 25).unref();
  }

  const decode = createFrameDecoder(message => bridge.handle(message));
  stdin.on('data', chunk => {
    try { decode(chunk); }
    catch (error) { log(`native frame rejected: ${error.message}`); stop(); }
  });
  stdin.on('end', stop);
  stdin.on('error', stop);
  stdout.on?.('error', stop);
  if (handleSignals) {
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }

  const listening = await listen();
  if (!listening) {
    process.send?.({ type: 'tab-ferre-ready' });
    log(`another host owns ${socketPath}; exiting${origin ? ` (${origin})` : ''}`);
    stop();
    return { listening: false, stop, status, bridge, workspace };
  }
  reaper = setInterval(() => { if (!reservation()) void workspace.sweep(); }, policy.sweepMs);
  reaper.unref?.();
  log(`host listening on ${socketPath}${origin ? ` for ${origin}` : ''}`);
  process.send?.({ type: 'tab-ferre-ready' });
  if (autoUpdates) stopUpdates = scheduleUpdates();
  return { listening: true, stop, status, bridge, workspace };
}
