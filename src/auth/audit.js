import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { codes } from '../errors.js';

export const auditRetentionMs = 30 * 24 * 60 * 60 * 1000;
export const auditMaxLines = 10000;
export const auditKeepFiles = 3;

export function hashUsername(username) {
  return createHash('sha256').update(String(username), 'utf8').digest('hex').slice(0, 16);
}

function permissionError(message) {
  return Object.assign(new Error(message), { code: codes.AUTH_PERMISSIONS, status: 500 });
}

// Audit records carry metadata only: the origin, a grant id, a hashed username and the
// outcome. A secret must never reach this file, so the caller builds the record.
function writeFilePrivate(path, text) {
  if (existsSync(path)) {
    appendFileSync(path, text, { mode: 0o600 });
    return;
  }
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  appendFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

function rotate(path, keep) {
  for (let index = keep - 1; index >= 1; index -= 1) {
    try { renameSync(`${path}.${index}.jsonl`, `${path}.${index + 1}.jsonl`); } catch {}
  }
  try { renameSync(path, `${path}.1.jsonl`); } catch {}
}

export function countAuditLines(path) {
  if (!existsSync(path)) return 0;
  try {
    const text = readFileSync(path, 'utf8');
    if (!text) return 0;
    const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
    return trimmed ? trimmed.split('\n').length : 0;
  } catch {
    return 0;
  }
}

function auditStartedAt(path) {
  if (!existsSync(path)) return null;
  try {
    const firstLine = readFileSync(path, 'utf8').split('\n', 1)[0];
    const at = JSON.parse(firstLine).at;
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function auditLog({
  path,
  now = Date.now,
  retentionMs = auditRetentionMs,
  maxLines = auditMaxLines,
  keep = auditKeepFiles,
  lines
}) {
  let lineCount = typeof lines === 'number' ? lines : 0;
  let startedAt = null;
  let loaded = typeof lines === 'number';

  // The file is read only after its mode is checked, and only when the first record is
  // written. A world-readable audit log must never be loaded into this process.
  function ensureLoaded() {
    if (loaded) return;
    if (!existsSync(path)) {
      lineCount = 0;
      startedAt = null;
      loaded = true;
      return;
    }
    let mode;
    try { mode = statSync(path).mode & 0o777; } catch { throw permissionError('Could not inspect the audit log'); }
    if (process.platform !== 'win32' && mode !== 0o600) {
      throw permissionError(`The audit log must be 600 but is ${mode.toString(8)}`);
    }
    lineCount = countAuditLines(path);
    startedAt = auditStartedAt(path);
    loaded = true;
  }

  return {
    path,
    record(entry) {
      ensureLoaded();
      const stamp = now();
      const expired = startedAt !== null && stamp - startedAt > retentionMs;
      if (lineCount >= maxLines || expired) {
        rotate(path, keep);
        lineCount = 0;
        startedAt = null;
      }
      const text = `${JSON.stringify({ at: new Date(stamp).toISOString(), ...entry })}\n`;
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFilePrivate(path, text);
      } catch (error) {
        throw permissionError(`Could not write audit log: ${error.message}`);
      }
      if (startedAt === null) startedAt = stamp;
      lineCount += 1;
    }
  };
}
