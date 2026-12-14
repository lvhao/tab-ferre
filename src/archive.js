import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './config.js';
import { retrySync, writePrivate } from './files.js';
import { redactText } from './redact.js';
import { normalizeKeepLiveMode } from './actions.js';

const dir = join(home, 'sessions');
const idPattern = /^[a-f0-9-]{36}$/;
// Page-derived views are cheap to rebuild and grow quickly: the AX tree alone can be hundreds
// of nodes. Keep them in memory for the live session, but do not rewrite them on every action.
const volatile = ['ax', 'axAt', 'console', 'errors'];
function persisted(session) {
  const state = { ...session };
  for (const key of volatile) delete state[key];
  return state;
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
        const mode = normalizeKeepLiveMode(session.keepLiveMode, Boolean(session.keepLive));
        session.keepLiveMode = mode;
        session.keepLive = mode === 'live';
        this.#sessions.set(id, session);
      } catch (error) {
        // One unreadable record must not keep the whole host from starting. Keep it aside
        // instead of retrying the same parse on every boot. The quarantined file is left as
        // it is (a corrupt record may still hold the last leaked value), but the message is
        // redacted: a JSON parse error can quote the state text verbatim.
        try { renameSync(path, join(dir, id, 'state.corrupt.json')); } catch {}
        console.error(`tab-ferre: skipped unreadable session ${id}: ${redactText(error?.message)}`);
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
    const mode = normalizeKeepLiveMode(session.keepLiveMode, Boolean(session.keepLive));
    session.keepLiveMode = mode;
    session.keepLive = mode === 'live';
    const path = join(dir, session.id);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writePrivate(join(path, 'state.json'), JSON.stringify(persisted(session)));
    this.#sessions.set(session.id, session);
  }
  log(session, action, outcome = 'ok', details) {
    session.logs.push({ at: Date.now(), action, outcome, ...(details ? { details } : {}) });
    session.logs = session.logs.slice(-300);
    this.save(session);
  }
  prune() {
    const closed = this.all().filter(item => item.mode === 'closed').sort((left, right) => right.created - left.created);
    for (const item of closed.slice(20)) {
      retrySync(() => rmSync(join(dir, item.id), { recursive: true, force: true }));
      this.#sessions.delete(item.id);
    }
  }
}
