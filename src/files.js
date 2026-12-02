import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// Windows keeps a file locked while another process (the host, an editor or a
// scanner) has it open, so replace operations can fail transiently with EPERM
// or EBUSY. Retry those instead of turning a normal update into a failure.
const transient = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

export function retrySync(operation, attempts = 20) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (attempt >= attempts || !transient.has(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(500, 25 * (attempt + 1)));
    }
  }
}

export function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

export function writePrivate(path, bytes) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    retrySync(() => renameSync(temporary, path));
  } finally {
    try { retrySync(() => rmSync(temporary, { force: true })); } catch {}
  }
}

// Create a file only when it does not exist yet. Hard links are atomic and
// avoid exposing a partially written key; FAT/exFAT and some network shares do
// not support them, so fall back to an exclusive create on those filesystems.
export function writeExclusive(path, bytes, { mode = 0o600 } = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode });
    try {
      linkSync(temporary, path);
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      try {
        writeFileSync(path, bytes, { flag: 'wx', mode });
        return true;
      } catch (fallback) {
        if (fallback.code === 'EEXIST') return false;
        throw fallback;
      }
    }
  } finally {
    try { retrySync(() => rmSync(temporary, { force: true })); } catch {}
  }
}

export function writeJson(path, value) {
  writePrivate(path, JSON.stringify(value, null, 2));
}
