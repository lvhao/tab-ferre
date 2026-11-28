import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { address, equal, home, secret } from './config.js';
import { fail, statusFor } from './errors.js';
import { redeemTicket } from './installation.js';

export class Bridge {
  constructor(server, onEvent, { timeoutMs = 20000, heartbeatMs = 20000 } = {}) {
    this.pending = new Map();
    this.ws = null;
    this.info = null;
    this.error = null;
    this.timeoutMs = timeoutMs;
    const path = join(home, 'extension.json');
    let paired;
    try { paired = JSON.parse(readFileSync(path)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.server = new WebSocketServer({ noServer: true, maxPayload: 4_000_000, perMessageDeflate: false });
    this.server.on('connection', ws => {
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      const beat = setInterval(() => {
        if (!ws.alive) return ws.terminate();
        ws.alive = false;
        try { ws.ping(); } catch { ws.terminate(); }
      }, heartbeatMs);
      beat.unref?.();
      ws.on('close', () => clearInterval(beat));
    });
    server.on('upgrade', (request, socket, head) => {
      const origin = request.headers.origin || '';
      if (request.url !== '/bridge' || request.headers.host !== address || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return socket.destroy();
      this.server.handleUpgrade(request, socket, head, ws => {
        const deadline = setTimeout(() => ws.terminate(), 5000);
        let accepted = false;
        ws.on('error', () => ws.terminate());
        ws.on('message', data => {
          try {
            const msg = JSON.parse(data);
            if (!accepted && msg.type === 'enroll') {
              if (this.ws || !redeemTicket(origin, msg.code)) return ws.close(1008, 'Invalid or expired pairing ticket, or extension already connected');
              paired = { origin, key: secret() };
              writeFileSync(`${path}.tmp`, JSON.stringify(paired), { mode: 0o600 });
              renameSync(`${path}.tmp`, path);
              ws.send(JSON.stringify({ type: 'paired', key: paired.key }));
              return ws.close();
            }
            if (!accepted) {
              if (msg.type !== 'hello' || !paired || origin !== paired.origin || !equal(paired.key, msg.key)) {
                if (!this.ws) this.error = { code: 'EXTENSION_UNAUTHORIZED', message: 'Bridge not authorized' };
                return ws.close(1008, 'Bridge not authorized');
              }
              if (this.ws) return ws.close(1013, 'Extension already connected');
              accepted = true;
              clearTimeout(deadline);
              this.ws = ws;
              this.info = { version: typeof msg.version === 'string' ? msg.version.slice(0, 40) : '' };
              this.error = null;
              onEvent({ type: 'inventory', sessions: msg.sessions });
              ws.send(JSON.stringify({ type: 'ready' }));
              return;
            }
            if (msg.type === 'ping') return ws.send('{"type":"pong"}');
            if (msg.type === 'event') return onEvent(msg);
            const entry = this.pending.get(msg.id);
            if (msg.type !== 'result' || !entry) return;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) entry.reject(fail(String(msg.error).slice(0, 300), statusFor(msg.code), msg.code || 'ACTION_FAILED'));
            else entry.resolve(msg.value);
          } catch { ws.terminate(); }
        });
        ws.on('close', () => {
          clearTimeout(deadline);
          if (this.ws !== ws) return;
          this.ws = null;
          this.info = null;
          this.error ||= { code: 'EXTENSION_OFFLINE', message: 'Extension disconnected' };
          for (const { reject, timer } of this.pending.values()) {
            clearTimeout(timer);
            reject(fail('Extension disconnected; outcome unknown, inspect the page before retrying', 503, 'OUTCOME_UNKNOWN'));
          }
          this.pending.clear();
        });
      });
    });
  }
  call(session, action, args = {}) {
    if (!this.ws || this.ws.readyState !== 1) throw fail('Chrome extension offline; open Chrome and reload TabFerre', 503, 'EXTENSION_OFFLINE');
    const ws = this.ws, id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(fail('Bridge timed out; outcome unknown, inspect the tab before retrying', 504, 'OUTCOME_UNKNOWN'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ type: 'command', id, session, action, args }));
    });
  }
  close() {
    for (const ws of this.server.clients) ws.terminate();
    this.server.close();
  }
}
