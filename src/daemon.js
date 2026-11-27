import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Archive } from './archive.js';
import { Bridge } from './bridge.js';
import { address, base, equal, fail, port, root, settings } from './config.js';
import { defaultTaskEmoji, emojiSpec, inputs, taskSpec, validate, validateAction, webUrl } from './actions.js';
import { lifecyclePolicy } from './lifecycle.js';

const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const summary = ({ id, origin, name, mode, created, frames, task, emoji }) =>
  ({ id, origin, name, mode, created, frameCount: frames.length, task: task || '', emoji: emoji || '' });
const taskText = value => {
  const task = typeof value === 'string' ? value.trim() : '';
  if (/\p{Cc}/u.test(task)) throw fail('Invalid task');
  return task;
};
const groupTitle = (task, emoji) => task ? `${emoji || defaultTaskEmoji} ${task}` : 'TabFerre 👉';
async function body(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    if ((length += chunk.length) > 65536) throw fail('Request too large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { throw fail('Invalid JSON'); }
}
export async function serve() {
  const keys = settings(), archive = new Archive(), busy = new Set(), leases = new Map(), policy = lifecyclePolicy();
  const active = () => [...archive.sessions.values()].filter(item => item.mode !== 'closed');
  async function closeSession(session, reason) {
    if (!['agent', 'opening'].includes(session.mode) || busy.has(session.id)) return false;
    if (!bridge.ws) return false;
    busy.add(session.id);
    try {
      await bridge.call(session.id, 'close');
      session.mode = 'closed';
      session.closedReason = reason;
      session.lastUsed = Date.now();
      session.leaseExpired = false;
      session.autoCloseError = undefined;
      archive.log(session, 'auto-close', reason);
      archive.prune();
      return true;
    } catch (error) {
      if (session.autoCloseError !== error.message) archive.log(session, 'auto-close', 'failed');
      session.autoCloseError = error.message;
      return false;
    } finally {
      busy.delete(session.id);
    }
  }
  async function closeOwned(owner, reason) {
    const owned = [...archive.sessions.values()].filter(item =>
      item.owner === owner && ['agent', 'opening'].includes(item.mode));
    const results = await Promise.all(owned.map(async session => ({
      session, closed: await closeSession(session, reason)
    })));
    for (const { session, closed } of results) {
      if (closed || session.mode === 'closed') continue;
      session.leaseExpired = true;
      archive.save(session);
    }
    return {
      closed: results.filter(item => item.closed).length,
      failed: results.filter(item => !item.closed).length
    };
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
    try {
      if (req.headers.host !== address || (req.headers.origin && req.headers.origin !== base)) throw fail('Local requests only', 403);
      const path = req.url;
      if (req.method === 'GET' && Object.hasOwn(files, path)) {
        const [file, type] = files[path];
        return send(readFileSync(join(root, 'viewer', file)), type);
      }
      const auth = req.headers.authorization?.replace(/^Bearer /, '');
      const viewer = equal(auth, keys.viewer), client = equal(auth, keys.client);
      if (!viewer && !client) throw fail('Authorization required', 401);
      if (req.method !== 'POST' || path !== '/rpc' || req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail('Unknown endpoint', 404);
      const { action, session: id, args = {} } = await body(req);
      const owner = req.headers['x-tab-ferre-owner'];
      if (!viewer && (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]{20,100}$/.test(owner))) throw fail('Missing client identity', 403);
      if (action === 'status') return send({ online: true, extension: Boolean(bridge.ws), pid: process.pid });
      if (action === 'shutdown' && client) {
        send({ stopped: true });
        return setImmediate(stop);
      }
      if (action === 'heartbeat' && client) {
        leases.set(owner, Date.now());
        return send({ leased: true });
      }
      if (action === 'release' && client) {
        leases.delete(owner);
        const result = await closeOwned(owner, 'released');
        for (const session of archive.sessions.values()) {
          if (session.owner === owner && session.mode === 'human') {
            session.leased = false;
            archive.save(session);
          }
        }
        return send(result);
      }
      if (action === 'list') return send([...archive.sessions.values()].filter(item => viewer || item.owner === owner).map(summary).reverse());
      if (action === 'open' && client) {
        validate({
          url: inputs.navigate.url, name: { type: 'string', maxLength: 80 },
          task: { ...taskSpec, optional: true }, emoji: { ...emojiSpec, optional: true }
        }, args);
        const url = webUrl(args.url);
        if (!bridge.ws) throw fail('Extension offline', 503);
        if (active().filter(item => item.owner === owner).length >= policy.maxTabsPerOwner)
          throw fail(`This agent already has ${policy.maxTabsPerOwner} active tabs; close one before opening another`, 409);
        if (active().length >= 12) throw fail('Close an existing session first', 409);
        if (url.origin === base) throw fail('The Viewer cannot be a sandbox tab');
        const task = taskText(args.task), emoji = task ? args.emoji || defaultTaskEmoji : '';
        const session = {
          id: randomUUID(), origin: url.origin, name: args.name || (task ? groupTitle(task, emoji) : url.host),
          task, emoji, owner, mode: 'opening',
          created: Date.now(), lastUsed: Date.now(), leased: leases.has(owner),
          frames: [], logs: [], ax: null, keepLive: false, settings: {}
        };
        archive.save(session);
        try {
          const result = await bridge.call(session.id, 'open', {
            url: url.href, group: task, title: groupTitle(task, emoji)
          });
          if (session.mode === 'opening') session.mode = result.mode;
          archive.log(session, 'open');
        } catch (error) {
          if (session.mode === 'opening' && error.status === 409) session.mode = 'closed';
          archive.log(session, 'open', 'failed');
          archive.prune();
          throw error;
        }
        return send(summary(session));
      }
      const session = archive.sessions.get(id);
      if (!session || (!viewer && session.owner !== owner)) throw fail('Unknown session', 404);
      if (!viewer) {
        session.lastUsed = Date.now();
        if (action === 'inspect') archive.save(session);
      }
      if (action === 'inspect') return send({
        ...summary(session), logs: session.logs, ax: session.ax, frames: session.frames,
        observationError: session.observationError || null, keepLive: session.keepLive || false,
        settings: session.settings || {}, console: session.console || [], errors: session.errors || []
      });
      if (action === 'frame' && viewer) {
        const bytes = archive.readFrame(session, args.seq);
        if (!bytes) throw fail('Frame expired', 404);
        return send(bytes, 'image/jpeg');
      }
      if (viewer ? !['take', 'resume', 'reveal'].includes(action) : !Object.hasOwn(inputs, action)) throw fail('Action not allowed', 403);
      if (viewer) validate({}, args); else validateAction(action, args);
      if (action === 'navigate' && webUrl(args.url).origin !== session.origin) throw fail('Navigation outside the session origin');
      if (session.mode === 'closed' || (!viewer && session.mode !== 'agent')) throw fail('Session is not under agent control', 409);
      if (busy.has(id) && !viewer && action !== 'handoff') throw fail('Session is busy; retry after observing it', 409);
      const exclusive = !viewer && action !== 'handoff';
      if (exclusive) busy.add(id);
      try {
        const result = await bridge.call(id, action, args);
        if (action === 'click' && args.new_tab) {
          const target = webUrl(result.newTabUrl);
          if (target.origin !== session.origin) throw fail('New-tab link leaves the session origin');
          if (active().filter(item => item.owner === owner).length >= policy.maxTabsPerOwner)
            throw fail(`This agent already has ${policy.maxTabsPerOwner} active tabs; close one before opening another`, 409);
          if (active().length >= 12) throw fail('Close an existing session first', 409);
          const child = {
            id: randomUUID(), origin: target.origin,
            name: session.task ? groupTitle(session.task, session.emoji) : target.host,
            task: session.task || '', emoji: session.emoji || '', owner, mode: 'opening',
            created: Date.now(), lastUsed: Date.now(), leased: leases.has(owner),
            frames: [], logs: [], ax: null, keepLive: false, settings: {}
          };
          archive.save(child);
          try {
            const opened = await bridge.call(child.id, 'open', {
              url: target.href, group: child.task, title: groupTitle(child.task, child.emoji)
            });
            child.mode = opened?.mode || 'agent';
            archive.log(child, 'open');
          } catch (error) {
            child.mode = 'closed';
            archive.log(child, 'open', 'failed');
            archive.prune();
            throw error;
          }
          result.newTab = summary(child);
        }
        if (['take', 'handoff', 'resume', 'reveal', 'close'].includes(action) && result?.mode) session.mode = result.mode;
        if (action === 'snapshot') session.ax = result;
        if (action === 'keep_live') session.keepLive = Boolean(result.enabled ?? result.keepLive);
        if (action === 'set') session.settings = { ...(session.settings || {}), ...(result.settings || {}) };
        if (action === 'console') session.console = args.clear ? [] : (result.console || result.entries || []);
        if (action === 'errors') session.errors = args.clear ? [] : (result.errors || result.entries || []);
        if (action === 'screenshot' && session.mode === 'agent' && (result.format || 'jpeg') === 'jpeg')
          archive.frame(session, result.data);
        archive.log(session, action);
        if (session.mode === 'closed') archive.prune();
        return send(result);
      } catch (error) { archive.log(session, action, 'failed'); throw error; }
      finally { if (exclusive) busy.delete(id); }
    } catch (error) {
      res.statusCode = error.status || 500;
      send({ error: error.status ? error.message : 'Local service error' });
    }
  });
  const bridge = new Bridge(server, event => {
    if (event.type === 'inventory') {
      for (const session of archive.sessions.values()) {
        if (session.mode === 'closed') continue;
        const peer = event.sessions.find(item => item.id === session.id);
        session.mode = peer && ['agent', 'human'].includes(peer.mode) ? peer.mode : 'closed';
        archive.log(session, 'reconnected', session.mode);
      }
      archive.prune();
    } else {
      const session = archive.sessions.get(event.session);
      if (!session || session.mode === 'closed' || !['agent', 'human', 'closed'].includes(event.mode)) return;
      session.mode = event.mode;
      archive.log(session, 'control', event.mode);
      archive.prune();
    }
  }, { timeoutMs: policy.commandMs });
  const recording = new Set();
  let reaping = false;
  async function reap() {
    if (reaping) return;
    reaping = true;
    try {
      const now = Date.now();
      for (const [owner, seen] of leases) {
        if (now - seen <= policy.leaseMs) continue;
        leases.delete(owner);
        await closeOwned(owner, 'lease-expired');
        for (const session of archive.sessions.values()) {
          if (session.owner === owner && session.mode === 'human') {
            session.leased = false;
            archive.save(session);
          }
        }
      }
      for (const session of archive.sessions.values()) {
        if ((!session.leased && !session.leaseExpired) || session.mode !== 'agent' || busy.has(session.id)) continue;
        if (session.leaseExpired || now - (session.lastUsed || session.created) > policy.idleMs)
          await closeSession(session, session.leaseExpired ? 'lease-expired' : 'idle');
      }
    } finally {
      reaping = false;
    }
  }
  const timer = setInterval(() => {
    if (!bridge.ws) return;
    for (const session of archive.sessions.values()) {
      if (session.mode !== 'agent' || busy.has(session.id) || recording.has(session.id)) continue;
      recording.add(session.id);
      bridge.call(session.id, 'observe').then(result => {
        if (session.mode !== 'agent') return;
        if (result.ax) session.ax = result.ax;
        session.observationError = null;
        archive.frame(session, result.data);
      }).catch(error => {
        if (session.mode !== 'agent' || session.observationError === error.message) return;
        session.observationError = error.message;
        archive.log(session, 'observe', 'failed');
      }).finally(() => recording.delete(session.id));
    }
  }, 1500);
  const reaper = setInterval(reap, policy.sweepMs);
  function stop() {
    clearInterval(timer);
    clearInterval(reaper);
    bridge.close();
    server.close();
    server.closeIdleConnections();
  }
  try { await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve)); }
  catch (error) { stop(); throw error; }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return stop;
}
