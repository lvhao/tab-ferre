import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './config.js';

const dir = join(home, 'sessions');
const idPattern = /^[a-f0-9-]{36}$/;
const maxFrames = 180, maxBytes = 12 * 1024 * 1024;
// Page-derived views are cheap to rebuild and grow quickly: the AX tree alone can be hundreds
// of nodes. Keep them in memory for the live session, but do not rewrite them on every action
// or observation frame.
const volatile = ['ax', 'axAt', 'console', 'errors'];
function persisted(session) {
  const state = { ...session };
  for (const key of volatile) delete state[key];
  return state;
}
function persist(path, data) {
  writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
export class Archive {
  #sessions = new Map();
  constructor() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const id of readdirSync(dir).filter(id => idPattern.test(id))) {
      const path = join(dir, id, 'state.json');
      try {
        const session = JSON.parse(readFileSync(path));
        if (!session || typeof session !== 'object' || session.id !== id) throw new Error('Invalid session state');
        this.#sessions.set(id, session);
      } catch (error) {
        // One unreadable record must not keep the whole daemon from starting. Keep it aside
        // instead of retrying the same parse on every boot.
        try { renameSync(path, join(dir, id, 'state.corrupt.json')); } catch {}
        console.error(`tab-ferre: skipped unreadable session ${id}: ${error.message}`);
      }
    }
  }
  get(id) {
    return this.#sessions.get(id);
  }
  all() {
    return [...this.#sessions.values()];
  }
  save(session) {
    const path = join(dir, session.id);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    persist(join(path, 'state.json'), JSON.stringify(persisted(session)));
    this.#sessions.set(session.id, session);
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
    const closed = this.all().filter(item => item.mode === 'closed').sort((left, right) => right.created - left.created);
    for (const item of closed.slice(20)) {
      rmSync(join(dir, item.id), { recursive: true, force: true });
      this.#sessions.delete(item.id);
    }
  }
}
