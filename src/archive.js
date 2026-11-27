import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './config.js';

const dir = join(home, 'sessions');
const idPattern = /^[a-f0-9-]{36}$/;
const maxFrames = 180, maxBytes = 12 * 1024 * 1024;
function persist(path, data) {
  writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
export class Archive {
  constructor() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.sessions = new Map();
    for (const id of readdirSync(dir).filter(id => idPattern.test(id))) {
      const session = JSON.parse(readFileSync(join(dir, id, 'state.json')));
      this.sessions.set(id, session);
    }
  }
  save(session) {
    const path = join(dir, session.id);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    persist(join(path, 'state.json'), JSON.stringify(session));
    this.sessions.set(session.id, session);
  }
  log(session, action, outcome = 'ok') {
    session.logs.push({ at: Date.now(), action, outcome });
    session.logs = session.logs.slice(-300);
    this.save(session);
  }
  frame(session, data) {
    if (typeof data !== 'string' || data.length > 3_000_000) return;
    const bytes = Buffer.from(data, 'base64');
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
    const frame = { seq: (session.frames.at(-1)?.seq || 0) + 1, at: Date.now(), bytes: bytes.length };
    const framePath = seq => join(dir, session.id, `${seq}.jpg`);
    persist(framePath(frame.seq), bytes);
    session.frames.push(frame);
    let total = session.frames.reduce((sum, item) => sum + item.bytes, 0);
    const expired = [];
    while (session.frames.length > maxFrames || total > maxBytes) {
      const oldest = session.frames.shift();
      total -= oldest.bytes;
      expired.push(oldest.seq);
    }
    this.save(session);
    for (const seq of expired) rmSync(framePath(seq), { force: true });
  }
  readFrame(session, seq) {
    if (!session.frames.some(frame => frame.seq === seq)) return null;
    const path = join(dir, session.id, `${seq}.jpg`);
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path) : null;
  }
  prune() {
    const closed = [...this.sessions.values()].filter(item => item.mode === 'closed').sort((left, right) => right.created - left.created);
    for (const item of closed.slice(20)) {
      rmSync(join(dir, item.id), { recursive: true, force: true });
      this.sessions.delete(item.id);
    }
  }
}
