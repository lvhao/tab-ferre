import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Archive } from './archive.js';
import { Bridge } from './bridge.js';
import { address, base, equal, fail, port, root, settings } from './config.js';
import { codes } from './errors.js';
import { lifecyclePolicy } from './lifecycle.js';
import { buildId } from './runtime.js';
import { createWorkspace } from './workspace.js';

const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
async function body(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    if ((length += chunk.length) > 65536) throw fail('Request too large', 413, codes.INVALID_REQUEST);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { throw fail('Invalid JSON', 400, codes.INVALID_REQUEST); }
}
export async function serve() {
  const keys = settings(), archive = new Archive(), policy = lifecyclePolicy();
  const build = buildId();
  let workspace;
  // Updating replaces the daemon even while commands are running: stop taking new work, hand the
  // in-flight callers a clear "outcome unknown" error, and exit so the new build can start.
  let pending = 0, drainState = null, stopped = false;
  const updating = () => fail('Daemon is updating; retry shortly', 503, codes.DAEMON_UPDATING);
  function beginInterrupt() {
    if (!drainState) {
      clearInterval(timer);
      clearInterval(reaper);
      drainState = { interrupted: pending };
    }
    return drainState;
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    function send(value, type = 'application/json') {
      res.setHeader('Content-Type', type);
      res.end(type === 'application/json' ? JSON.stringify(value) : value);
    }
    const started = Date.now();
    let counted = false;
    try {
      if (req.headers.host !== address || (req.headers.origin && req.headers.origin !== base)) throw fail('Local requests only', 403, codes.FORBIDDEN);
      const path = req.url;
      if (req.method === 'GET' && Object.hasOwn(files, path)) {
        const [file, type] = files[path];
        return send(readFileSync(join(root, 'viewer', file)), type);
      }
      const auth = req.headers.authorization?.replace(/^Bearer /, '');
      const viewer = equal(auth, keys.viewer), client = equal(auth, keys.client);
      if (!viewer && !client) throw fail('Authorization required', 401, codes.UNAUTHORIZED);
      if (req.method !== 'POST' || path !== '/rpc' || req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail('Unknown endpoint', 404, codes.NOT_FOUND);
      const { action, session: id, args = {} } = await body(req);
      const owner = req.headers['x-tab-ferre-owner'];
      if (!viewer && (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]{20,100}$/.test(owner))) throw fail('Missing client identity', 403, codes.FORBIDDEN);
      if (action === 'status') return send({
        online: true, extension: workspace.status().extension, pid: process.pid, root, build, node: process.execPath,
        draining: Boolean(drainState), pending
      });
      if (action === 'shutdown' && client) {
        const state = beginInterrupt();
        send({ stopped: true, interrupted: state.interrupted });
        return setImmediate(stop);
      }
      if (drainState) throw updating();
      pending++;
      counted = true;
      const actor = { viewer, owner };
      if (action === 'heartbeat' && client) return send(workspace.heartbeat(owner));
      if (action === 'release' && client) return send(await workspace.release(owner));
      if (action === 'round_end' && client) return send(await workspace.endRound(owner, args));
      if (action === 'list') return send(workspace.list(actor));
      if (action === 'open' && client) return send(await workspace.open(owner, args, started));
      if (action === 'inspect') return send(workspace.inspect(actor, id, args));
      if (action === 'frame' && viewer) return send(workspace.frame(actor, id, args.seq), 'image/jpeg');
      return send(await workspace.perform(actor, id, action, args));
    } catch (error) {
      res.statusCode = error.status || 500;
      send({
        error: error.status ? error.message : 'Local service error',
        code: error.code || (error.status ? codes.ACTION_FAILED : codes.INTERNAL_ERROR)
      });
    } finally {
      if (counted) pending--;
    }
  });
  const bridge = new Bridge(server, event => workspace?.bridgeEvent(event), { timeoutMs: policy.commandMs });
  workspace = createWorkspace({ archive, bridge, policy });
  const timer = setInterval(() => { void workspace.record(); }, 1500);
  const reaper = setInterval(() => { void workspace.sweep(); }, policy.sweepMs);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearInterval(reaper);
    bridge.close();
    server.close();
    server.closeIdleConnections();
  }
  const terminate = () => { beginInterrupt(); stop(); };
  try { await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve)); }
  catch (error) { stop(); throw error; }
  process.once('SIGTERM', terminate);
  process.once('SIGINT', terminate);
  return stop;
}
