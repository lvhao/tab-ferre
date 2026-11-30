import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { home } from './config.js';
import { readJson } from './files.js';

// setup and both kinds of update share this lock. A crashed installer can be retried;
// a live installer (including one doing a slow download) keeps its lock.
export function installationLock(directory = home) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'install.lock'), nonce = randomUUID();
  if (existsSync(path)) {
    const previous = readJson(path);
    let alive = true;
    if (Number.isInteger(previous?.pid) && previous.pid > 0) {
      try { process.kill(previous.pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
    } else {
      alive = Date.now() - statSync(path).mtimeMs < 600000;
    }
    if (!alive) {
      const recovery = `${path}.recovery`;
      try { mkdirSync(recovery, { mode: 0o700 }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw Object.assign(new Error('Another installer is recovering its lock; retry shortly'), { code: 'UPDATE_BUSY' });
      }
      try {
        const current = readJson(path);
        if (JSON.stringify(current) === JSON.stringify(previous)) rmSync(path, { force: true });
      } finally { rmSync(recovery, { recursive: true, force: true }); }
    }
  }
  try { writeFileSync(path, JSON.stringify({ pid: process.pid, nonce }), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Object.assign(new Error('Another installation or update is running; retry after it finishes'), { code: 'UPDATE_BUSY' });
  }
  return () => { if (readJson(path)?.nonce === nonce) rmSync(path, { force: true }); };
}
