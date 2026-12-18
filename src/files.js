import {
  chmodSync, copyFileSync, constants as fsConstants, linkSync, lstatSync, mkdirSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fail } from './errors.js';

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

// --- Download/upload sandbox -------------------------------------------------
// These primitives deliberately take `home`/`root` as arguments. config.js imports this module,
// so importing config here would create a cycle.

const windows = process.platform === 'win32';
const nameBytes = 200;
const nameAttempts = 1000;
const uploadFilesMax = 10;
const uploadBytesDefault = 50 * 1024 * 1024;
const uploadBytesMax = 200 * 1024 * 1024;
const downloadTtlMs = 7 * 24 * 60 * 60 * 1000;
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
// Characters Windows cannot store in a name, plus C0 controls and DEL. Rejecting them on every
// platform keeps one filename policy instead of a POSIX-only sandbox that breaks on Windows.
const forbidden = /[<>:"/\\|?*\u0000-\u001f\u007f]/u;
const forbiddenAll = /[<>:"/\\|?*\u0000-\u001f\u007f]/gu;
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function cutBytes(text, max) {
  let result = '';
  let used = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (used + size > max) break;
    result += character;
    used += size;
  }
  return result;
}

// ext4/NTFS allow 255 bytes per segment; 200 leaves room for a -999 suffix. Keep the extension
// when it is plausible and never cut a multi-byte character in half.
function fitBytes(name, max) {
  if (Buffer.byteLength(name) <= max) return name;
  const dot = name.lastIndexOf('.');
  let extension = dot > 0 ? name.slice(dot) : '';
  if (Buffer.byteLength(extension) > 32 || Buffer.byteLength(extension) >= max) extension = '';
  const stem = extension ? name.slice(0, dot) : name;
  return cutBytes(stem, Math.max(1, max - Buffer.byteLength(extension))) + extension;
}

function candidateName(name, index) {
  if (index === 0) return name;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const stem = extension ? name.slice(0, dot) : name;
  const suffix = `-${index}`;
  // Keep the sibling suffix inside the same 200-byte budget as the original name.
  const room = nameBytes - Buffer.byteLength(suffix) - Buffer.byteLength(extension);
  return cutBytes(stem, Math.max(1, room)) + suffix + extension;
}

function exists(path) {
  try { lstatSync(path); return true; }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// `sanitize: false` is the caller-facing policy: an explicit path argument that is not a single
// safe filename is a caller error, never silently rewritten. `sanitize: true` is the server-name
// policy: Content-Disposition is outside our control, so keep the basename and clean the rest.
export function safeFilename(value, { sanitize = false, fallback = 'download', maxBytes = nameBytes } = {}) {
  if (!sanitize && typeof value !== 'string') throw fail('Invalid file name', 400, 'INVALID_REQUEST');
  let name = typeof value === 'string' ? value : '';
  if (sanitize) {
    const label = typeof fallback === 'string' && fallback && !forbidden.test(fallback) &&
      !/[. ]$/u.test(fallback) && !reserved.test(fallback) ? fallback : 'download';
    name = name.split(/[\\/]/u).pop();
    name = name.replace(forbiddenAll, '_').replace(/^ +/u, '').replace(/[. ]+$/u, '');
    if (!name || name === '.' || name === '..') name = label;
    if (reserved.test(name)) name = `_${name}`;
  } else if (!name || name === '.' || name === '..' || forbidden.test(name) ||
    name.startsWith(' ') || /[. ]$/u.test(name) || reserved.test(name)) {
    throw fail('Invalid file name', 403, 'PATH_DENIED');
  }
  const limit = Math.max(1, Math.floor(Number(maxBytes) || nameBytes));
  name = fitBytes(name, limit).replace(/^ +/u, '').replace(/[. ]+$/u, '');
  if (!name || name === '.' || name === '..') {
    if (!sanitize) throw fail('Invalid file name', 403, 'PATH_DENIED');
    name = 'download';
  }
  if (reserved.test(name)) {
    if (!sanitize) throw fail('Invalid file name', 403, 'PATH_DENIED');
    name = `_${name}`;
  }
  return name;
}

// Create (and tighten) `~/.tab-ferre/downloads/<session>`. The session id is also the directory
// name, so it is validated here rather than trusting every caller to pass a UUID.
export function sessionDownloadDir(home, session, { create = true } = {}) {
  if (typeof home !== 'string' || !isAbsolute(home)) throw fail('Invalid home directory', 500, 'INTERNAL_ERROR');
  const id = typeof session === 'string' ? session : '';
  if (!sessionPattern.test(id)) throw fail('Invalid session id', 400, 'INVALID_REQUEST');
  const base = join(home, 'downloads');
  const dir = join(base, id);
  if (create) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode is filtered by umask and ignored for an existing directory.
    if (!windows) {
      chmodSync(base, 0o700);
      chmodSync(dir, 0o700);
    }
  }
  return dir;
}

// Pick the first free `stem[-n].ext`. This is only a hint: moveInto re-checks under EEXIST so a
// racing writer can never make us overwrite its file.
export function uniqueDownloadPath(dir, name) {
  if (typeof dir !== 'string' || !dir) throw fail('Invalid download directory', 400, 'INVALID_REQUEST');
  const safe = safeFilename(name);
  for (let index = 0; index < nameAttempts; index++) {
    const candidate = join(dir, candidateName(safe, index));
    if (!exists(candidate)) return candidate;
  }
  throw fail(`No free file name after ${nameAttempts} attempts`, 409, 'CONFLICT');
}

const fileOps = Object.freeze({
  link: linkSync, copy: copyFileSync, unlink: unlinkSync, chmod: chmodSync,
  rm: rmSync, mkdir: mkdirSync, lstat: lstatSync
});

// Move a completed Chrome download into the session directory without ever overwriting. A hard
// link is atomic and keeps a single inode; EXDEV/EPERM fall back to an exclusive copy. Any
// failure after the destination exists removes it, so a half file is never left behind.
// `ops` is a test seam for filesystems this machine cannot provide (EXDEV, mid-copy failure).
export function moveInto(source, dir, name = basename(source), { mode = 0o600, ops = null } = {}) {
  if (typeof source !== 'string' || !source || typeof dir !== 'string' || !dir)
    throw fail('Invalid move', 400, 'INVALID_REQUEST');
  const io = ops ? { ...fileOps, ...ops } : fileOps;
  let info;
  try { info = io.lstat(source); }
  catch (error) {
    if (error.code === 'ENOENT') throw fail('Source file not found', 404, 'FILE_NOT_FOUND');
    throw error;
  }
  // lstat: a symlink is not a finished download, and chmod/hard-link would follow it.
  if (!info.isFile()) throw fail('Source is not a file', 400, 'INVALID_REQUEST');
  const safe = safeFilename(name);
  io.mkdir(dir, { recursive: true, mode: 0o700 });
  for (let index = 0; index < nameAttempts; index++) {
    const dest = join(dir, candidateName(safe, index));
    let linked = false;
    let copying = false;
    try {
      try {
        io.link(source, dest);
        linked = true;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        if (error.code !== 'EXDEV' && error.code !== 'EPERM') throw error;
        // COPYFILE_EXCL can create the destination before failing, so mark it first.
        copying = true;
        io.copy(source, dest, fsConstants.COPYFILE_EXCL);
        linked = true;
      }
      if (!windows) io.chmod(dest, mode);
      // Chrome can still hold the source handle on Windows; retry EPERM/EBUSY/EACCES before
      // giving up, then let the catch below remove the destination.
      retrySync(() => io.unlink(source));
      return { path: dest, name: basename(dest), bytes: info.size };
    } catch (error) {
      // The destination belongs to another writer; leave it alone and try the next suffix.
      if (!linked && error.code === 'EEXIST') continue;
      if (linked || copying) { try { io.rm(dest, { force: true }); } catch {} }
      throw error;
    }
  }
  throw fail(`No free file name after ${nameAttempts} attempts`, 409, 'CONFLICT');
}

// Validate upload candidates against one configured directory. Every candidate is realpath'd
// before the comparison, so `..`, an absolute path elsewhere and a symlink that points out all
// resolve outside the root and are refused. Relative names are joined to the root first, which
// keeps the common case (`report.pdf`) short in MCP arguments.
export function resolveUploads(root, files, {
  maxBytes = uploadBytesDefault,
  maxTotalBytes = uploadBytesMax,
  maxCount = uploadFilesMax
} = {}) {
  const countLimit = Math.min(Math.max(1, Math.floor(Number(maxCount) || uploadFilesMax)), uploadFilesMax);
  if (!Array.isArray(files) || files.length === 0)
    throw fail(`Upload requires 1-${countLimit} files`, 400, 'INVALID_REQUEST');
  if (files.length > countLimit)
    throw fail(`Upload accepts at most ${countLimit} files`, 413, 'FILE_TOO_LARGE');
  if (typeof root !== 'string' || !root) throw fail('Invalid upload root', 500, 'INTERNAL_ERROR');
  let rootReal;
  try { rootReal = realpathSync(root); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      throw fail('Upload root not found', 404, 'FILE_NOT_FOUND');
    throw error;
  }
  if (!statSync(rootReal).isDirectory()) throw fail('Upload root is not a directory', 400, 'INVALID_REQUEST');
  const limit = boundedBytes(maxBytes, uploadBytesDefault, uploadBytesMax);
  const totalLimit = boundedBytes(maxTotalBytes, uploadBytesMax, uploadBytesMax);
  const resolved = [];
  let total = 0;
  for (const value of files) {
    if (typeof value !== 'string' || !value || value.includes('\0'))
      throw fail('Invalid upload path', 400, 'INVALID_REQUEST');
    const candidate = isAbsolute(value) ? value : join(rootReal, value);
    let real;
    try { real = realpathSync(candidate); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        throw fail('Upload file not found', 404, 'FILE_NOT_FOUND');
      throw error;
    }
    const rel = relative(rootReal, real);
    if (rel === '') throw fail('Upload path must be a file inside the upload directory', 400, 'INVALID_REQUEST');
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw fail('Upload path is outside the upload directory', 403, 'FILE_PATH_DENIED');
    const info = statSync(real);
    if (!info.isFile()) throw fail('Upload path is not a file', 400, 'INVALID_REQUEST');
    if (info.size > limit) throw fail('Upload file exceeds the size limit', 413, 'FILE_TOO_LARGE');
    total += info.size;
    if (total > totalLimit) throw fail('Upload exceeds the total size limit', 413, 'FILE_TOO_LARGE');
    resolved.push({ path: real, bytes: info.size });
  }
  return resolved;
}

function boundedBytes(value, fallback, maximum) {
  const requested = Number(value);
  return Math.min(Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : fallback, maximum);
}

// Remove whole session directories older than the TTL. Files directly in downloads/ and files
// inside live session directories are user data and are never touched.
export function sweepDownloads(home, { ttlMs = downloadTtlMs, now = Date.now() } = {}) {
  if (typeof home !== 'string' || !isAbsolute(home)) throw fail('Invalid home directory', 500, 'INTERNAL_ERROR');
  const root = join(home, 'downloads');
  const removed = [];
  const failed = [];
  let entries;
  try {
    if (!lstatSync(root).isDirectory()) return { removed, failed };
    entries = readdirSync(root);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { removed, failed };
    throw error;
  }
  const requested = Number(ttlMs);
  const ttl = Number.isFinite(requested) && requested >= 0 ? requested : downloadTtlMs;
  for (const entry of entries) {
    const path = join(root, entry);
    let info;
    try { info = lstatSync(path); }
    catch { failed.push(entry); continue; }
    // A symlink is not a session directory; unlinking it would be surprising for the owner.
    if (!info.isDirectory()) continue;
    if (info.mtimeMs > now - ttl) continue;
    try {
      retrySync(() => rmSync(path, { recursive: true, force: true }));
      removed.push(entry);
    } catch { failed.push(entry); }
  }
  return { removed, failed };
}
