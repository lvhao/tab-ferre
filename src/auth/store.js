import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { codes, fail } from '../errors.js';
import { home as defaultHome } from '../config.js';
import { writePrivate } from '../files.js';
import { auditLog, hashUsername } from './audit.js';
import { createBackend, keyBytes } from './vault.js';

const vaultVersion = 1;
const grantsVersion = 1;
const defaultTtlSeconds = 900;
const minTtlSeconds = 60;
const maxTtlSeconds = 3600;
const maxSecretLength = 4096;
const maxUsernameLength = 256;
const maxLabelLength = 64;
const maxOriginLength = 2048;
const perOriginLimit = 1;
const globalLimit = 20;
const defaultLockWaitMs = 2000;
const defaultLockStaleMs = 10000;
const defaultHeartbeatMs = 1000;

const controlCharacters = /[\u0000-\u001f\u007f]/;

function readLockOwner(path) {
  try {
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

// Signal 0 only checks existence. EPERM means the pid exists but belongs to another user.
function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function invalid(message) {
  return fail(message, 400, codes.INVALID_ARGS);
}

function permission(message) {
  return fail(message, 500, codes.AUTH_PERMISSIONS);
}

function internal(message) {
  return fail(message, 500, codes.INTERNAL_ERROR);
}

function unavailable(backend, message = 'Credential backend unavailable') {
  return Object.assign(fail(message, 503, codes.AUTH_BACKEND_UNAVAILABLE), {
    details: { backend: backend?.name || 'unknown' }
  });
}

function conflict(lock) {
  return Object.assign(fail('Another process is updating the vault', 409, codes.CONFLICT), {
    details: { lock }
  });
}

function missing(grantId) {
  return Object.assign(fail('No credential grant matches that id', 403, codes.AUTH_GRANT_MISSING), {
    details: { grantId }
  });
}

function expired(grant) {
  return Object.assign(fail(`Credential grant expired at ${grant.expiresAt}`, 403, codes.AUTH_GRANT_EXPIRED), {
    details: { grantId: grant.grantId, expiresAt: grant.expiresAt }
  });
}

// Origin matching is exact: scheme, host and port all count, and a path, query, fragment
// or embedded credential makes the value ambiguous, so it is rejected instead of reduced.
export function normalizeOrigin(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxOriginLength) {
    throw invalid('origin must be a non-empty http(s) URL');
  }
  let url;
  try { url = new URL(value.trim()); } catch { throw invalid('origin must be a valid http(s) URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('origin must use http or https');
  if (url.username || url.password) throw invalid('origin must not contain credentials');
  if (url.search || url.hash) throw invalid('origin must not contain a query or fragment');
  if (url.pathname !== '/' && url.pathname !== '') throw invalid('origin must not contain a path');
  return url.origin;
}

function cleanText(value, field, max, { required }) {
  if (value === undefined || value === null) {
    if (required) throw invalid(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw invalid(`${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw invalid(`${field} must not be empty`);
  if (trimmed.length > max) throw invalid(`${field} must be at most ${max} characters`);
  if (controlCharacters.test(trimmed)) throw invalid(`${field} must not contain control characters`);
  return trimmed;
}

export function validateGrantInput({ origin, username, secret, label, ttlSeconds } = {}) {
  const normalizedOrigin = normalizeOrigin(origin);
  const normalizedUser = cleanText(username, 'username', maxUsernameLength, { required: true });
  if (typeof secret !== 'string' || !secret.length) throw invalid('secret must be a non-empty string');
  if (secret.length > maxSecretLength) throw invalid(`secret must be at most ${maxSecretLength} characters`);
  let ttl = defaultTtlSeconds;
  if (ttlSeconds !== undefined) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < minTtlSeconds || ttlSeconds > maxTtlSeconds) {
      throw invalid(`ttlSeconds must be an integer between ${minTtlSeconds} and ${maxTtlSeconds}`);
    }
    ttl = ttlSeconds;
  }
  return {
    origin: normalizedOrigin,
    username: normalizedUser,
    secret,
    label: cleanText(label, 'label', maxLabelLength, { required: false }),
    ttlSeconds: ttl
  };
}

function publicGrant(grant, now) {
  return {
    grantId: grant.grantId,
    origin: grant.origin,
    username: grant.username,
    label: grant.label ?? null,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    ...(now === undefined ? {} : { expired: Date.parse(grant.expiresAt) <= now })
  };
}

function aad(origin, grantId) {
  return Buffer.from(`${origin}\u0000${grantId}`, 'utf8');
}

export function encryptSecret(key, secret, origin, grantId) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(origin, grantId));
  const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url');
}

export function decryptSecret(key, payload, origin, grantId) {
  const packed = Buffer.from(String(payload), 'base64url');
  if (packed.length <= 12 + 16) throw internal('Credential record is truncated');
  const nonce = packed.subarray(0, 12);
  const tag = packed.subarray(packed.length - 16);
  const body = packed.subarray(12, packed.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad(origin, grantId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const vaultFile = 'vault.enc';
const grantsFile = 'grants.json';
const auditFile = 'audit.jsonl';

export function createAuthStore({
  home = defaultHome,
  backend = createBackend(),
  now = () => Date.now(),
  audit = {},
  lockWaitMs = defaultLockWaitMs,
  lockStaleMs = defaultLockStaleMs,
  heartbeatMs = defaultHeartbeatMs
} = {}) {
  const host = osHostname();
  const dir = join(home, 'auth');
  const vaultPath = join(dir, vaultFile);
  const grantsPath = join(dir, grantsFile);
  const auditPath = join(dir, auditFile);
  const log = auditLog({ path: auditPath, now, ...audit });

  let tail = Promise.resolve();
  function queue(task) {
    const run = tail.then(task, task);
    tail = run.then(() => {}, () => {});
    return run;
  }

  function assertMode(path, expected, label) {
    if (process.platform === 'win32') return;
    let mode;
    try { mode = statSync(path).mode & 0o777; } catch { throw permission(`Could not inspect the ${label}`); }
    if (mode !== expected) {
      throw permission(`The ${label} must be ${expected.toString(8)} but is ${mode.toString(8)}`);
    }
  }

  // Every operation re-checks the layout so a grant can never be read from (or written to)
  // a vault that another account could open. Missing files are fine; wrong modes are not.
  function checkLayout() {
    if (!existsSync(dir)) return false;
    assertMode(dir, 0o700, 'auth directory');
    for (const [path, label] of [[vaultPath, 'vault file'], [grantsPath, 'grants file'], [auditPath, 'audit log']]) {
      if (existsSync(path)) assertMode(path, 0o600, label);
    }
    return true;
  }

  function ensureDir() {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      throw permission('Could not create the auth directory');
    }
    checkLayout();
  }

  function readGrants() {
    if (!existsSync(grantsPath)) return [];
    let data;
    try { data = JSON.parse(readFileSync(grantsPath, 'utf8')); } catch { throw internal('The grants file is not valid JSON'); }
    if (!data || !Array.isArray(data.grants)) throw internal('The grants file has an unexpected shape');
    for (const entry of data.grants) {
      const valid = entry && typeof entry.grantId === 'string' && entry.grantId &&
        typeof entry.origin === 'string' && typeof entry.username === 'string' &&
        typeof entry.createdAt === 'string' && Number.isFinite(Date.parse(entry.createdAt)) &&
        typeof entry.expiresAt === 'string' && Number.isFinite(Date.parse(entry.expiresAt)) &&
        (entry.label === undefined || entry.label === null || typeof entry.label === 'string');
      if (!valid) throw internal('The grants file has an entry with an unexpected shape');
    }
    return data.grants;
  }

  function readVault() {
    if (!existsSync(vaultPath)) return new Map();
    let data;
    try { data = JSON.parse(readFileSync(vaultPath, 'utf8')); } catch { throw internal('The vault file is not valid JSON'); }
    if (!data || typeof data.records !== 'object' || data.records === null) {
      throw internal('The vault file has an unexpected shape');
    }
    for (const value of Object.values(data.records)) {
      if (typeof value !== 'string' || !value) throw internal('The vault file has an entry with an unexpected shape');
    }
    return new Map(Object.entries(data.records));
  }

  function writeGrants(grants) {
    try {
      writePrivate(grantsPath, JSON.stringify({ version: grantsVersion, grants }, null, 2));
    } catch {
      throw permission('Could not write the grants file');
    }
  }

  function writeVault(records) {
    try {
      writePrivate(vaultPath, JSON.stringify({ version: vaultVersion, records: Object.fromEntries(records) }));
    } catch {
      throw permission('Could not write the vault file');
    }
  }

  function decodeKey(raw) {
    if (typeof raw !== 'string') return null;
    const key = Buffer.from(raw, 'base64url');
    return key.length === keyBytes ? key : null;
  }

  // A lock is owned by a token in its file: pid + random token + host. Reclaiming it
  // requires evidence that the owner is gone, never just an old mtime: a grant that holds
  // the lock through a slow keychain write is still alive and must not be stolen. The
  // heartbeat (mtime refresh) only matters when the pid cannot be checked, i.e. the lock
  // was written by another host on a shared filesystem.
  function lockOwnerIsStale(lockPath) {
    let stat;
    try { stat = statSync(lockPath); } catch { return false; }
    const age = Date.now() - stat.mtimeMs;
    const owner = readLockOwner(lockPath);
    if (!owner) return age > lockStaleMs;
    if (owner.host === host) return !pidIsAlive(owner.pid);
    return age > lockStaleMs;
  }

  // Only one process may reclaim at a time; the guard keeps the check-and-unlink atomic
  // between reclaimers, and an abandoned guard expires with the same stale timeout.
  function reclaimLock(lockPath, guardPath) {
    if (!lockOwnerIsStale(lockPath)) return false;
    let guard;
    try {
      guard = openSync(guardPath, 'wx', 0o600);
    } catch {
      try {
        if (Date.now() - statSync(guardPath).mtimeMs > lockStaleMs) unlinkSync(guardPath);
      } catch {}
      return false;
    }
    try {
      if (!lockOwnerIsStale(lockPath)) return false;
      try { unlinkSync(lockPath); } catch {}
      return true;
    } finally {
      try { closeSync(guard); } catch {}
      try { unlinkSync(guardPath); } catch {}
    }
  }

  async function withFileLock(name, onTimeout, task) {
    ensureDir();
    const lockPath = join(dir, name);
    const guardPath = `${lockPath}.reclaim`;
    const token = randomBytes(12).toString('hex');
    const owner = JSON.stringify({ pid: process.pid, token, host, at: new Date().toISOString() });
    const deadline = Date.now() + lockWaitMs;
    for (;;) {
      let descriptor = null;
      try {
        descriptor = openSync(lockPath, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw permission(`Could not lock ${name}`);
        reclaimLock(lockPath, guardPath);
        if (Date.now() > deadline) throw onTimeout();
        await delay(25);
        continue;
      }
      try {
        writeFileSync(descriptor, owner);
      } catch {
        try { closeSync(descriptor); } catch {}
        try { unlinkSync(lockPath); } catch {}
        throw permission(`Could not lock ${name}`);
      }
      closeSync(descriptor);
      // A reclaim could have judged the still-empty file stale between create and write.
      // Reading the token back proves the file at the path is the one this process wrote.
      const confirmed = readLockOwner(lockPath);
      if (!confirmed || confirmed.token !== token) continue;
      const beat = setInterval(() => {
        try { const now = new Date(); utimesSync(lockPath, now, now); } catch {}
      }, heartbeatMs);
      beat.unref?.();
      try {
        return await task();
      } finally {
        clearInterval(beat);
        const current = readLockOwner(lockPath);
        if (current && current.token === token) {
          try { unlinkSync(lockPath); } catch {}
        }
      }
    }
  }

  // The master key is created at most once. Inside the lock a second read decides whether
  // another process won the race, so a concurrent grant can never replace the key of a
  // vault that is already encrypted with it.
  async function masterKey({ create }) {
    if (!(await backend.available())) return null;
    let raw;
    try { raw = await backend.get(); } catch { throw unavailable(backend); }
    if (raw) {
      const key = decodeKey(raw);
      if (!key) throw unavailable(backend, 'The stored vault master key is invalid');
      return key;
    }
    if (!create) return null;
    return withFileLock('vault.lock', () => unavailable(backend, 'Timed out initializing the vault master key'), async () => {
      let second = null;
      try { second = await backend.get(); } catch { throw unavailable(backend); }
      if (second) {
        const key = decodeKey(second);
        if (!key) throw unavailable(backend, 'The stored vault master key is invalid');
        return key;
      }
      const key = randomBytes(keyBytes);
      try { await backend.set(key.toString('base64url')); } catch { throw unavailable(backend, 'Could not store the vault master key'); }
      return key;
    });
  }

  async function grant(args) {
    const input = validateGrantInput(args);
    if (!(await backend.available())) throw unavailable(backend);
    return withFileLock('store.lock', () => conflict('store.lock'), async () => {
      checkLayout();
      const grants = readGrants();
      const records = readVault();
      const stamp = now();
      const existing = grants.find(entry => entry.origin === input.origin && entry.username === input.username);
      const active = existing && Date.parse(existing.expiresAt) > stamp ? existing : null;
      if (!active) {
        const effective = grants.filter(entry => Date.parse(entry.expiresAt) > stamp);
        if (effective.some(entry => entry.origin === input.origin)) {
          throw Object.assign(fail('That origin already has a credential grant', 409, codes.AUTH_LIMIT), {
            details: { limit: perOriginLimit }
          });
        }
        if (effective.length >= globalLimit) {
          throw Object.assign(fail(`The vault holds at most ${globalLimit} grant(s)`, 409, codes.AUTH_LIMIT), {
            details: { limit: globalLimit }
          });
        }
      }
      const key = await masterKey({ create: true });
      const grantId = `g_${randomBytes(16).toString('hex')}`;
      const createdAt = new Date(stamp).toISOString();
      const expiresAt = new Date(stamp + input.ttlSeconds * 1000).toISOString();
      records.set(grantId, encryptSecret(key, input.secret, input.origin, grantId));
      writeVault(records);
      const next = grants.filter(entry => entry !== existing);
      next.push({
        grantId,
        origin: input.origin,
        username: input.username,
        label: input.label,
        createdAt,
        expiresAt
      });
      writeGrants(next);
      if (existing) {
        records.delete(existing.grantId);
        writeVault(records);
      }
      log.record({
        op: existing ? 'grant_replaced' : 'grant',
        origin: input.origin,
        grantId,
        usernameHash: hashUsername(input.username),
        result: 'ok',
        ...(existing ? { replaced: existing.grantId } : {})
      });
      return {
        operation: 'grant',
        backend: backend.name,
        grant: publicGrant({ grantId, origin: input.origin, username: input.username, label: input.label, createdAt, expiresAt })
      };
    });
  }

  async function status() {
    checkLayout();
    const grants = readGrants();
    const records = grants.length ? readVault() : null;
    let ready = false;
    try { ready = await backend.available(); } catch { ready = false; }
    let vaultReady = false;
    if (ready) {
      // An empty vault is ready only when the backend answers "no key" cleanly. A binary
      // that exists but fails (locked keychain, denied access) must report false here even
      // before the first grant, otherwise status would promise a grant that cannot work.
      try {
        const raw = await backend.get();
        const keyReady = raw === null ? grants.length === 0 : decodeKey(raw) !== null;
        vaultReady = keyReady && (records === null || grants.every(entry => records.has(entry.grantId)));
      } catch { vaultReady = false; }
    }
    return {
      operation: 'status',
      backend: backend.name,
      vaultReady,
      grantCount: grants.length,
      auditPath
    };
  }

  function list() {
    checkLayout();
    const stamp = now();
    const grants = readGrants()
      .slice()
      .sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt))
      .map(entry => publicGrant(entry, stamp));
    return { operation: 'list', grants };
  }

  function revoke({ grantId, origin } = {}) {
    if (!grantId && !origin) throw invalid('grantId or origin is required');
    const wantedOrigin = origin === undefined ? null : normalizeOrigin(origin);
    if (grantId !== undefined && typeof grantId !== 'string') throw invalid('grantId must be a string');
    return withFileLock('store.lock', () => conflict('store.lock'), () => {
      checkLayout();
      const grants = readGrants();
      const targets = grants.filter(entry => (grantId ? entry.grantId === grantId : entry.origin === wantedOrigin));
      if (!targets.length) return { operation: 'revoke', revoked: 0 };
      const records = readVault();
      const removed = new Set(targets.map(entry => entry.grantId));
      writeGrants(grants.filter(entry => !removed.has(entry.grantId)));
      let changed = false;
      for (const id of removed) changed = records.delete(id) || changed;
      if (changed) writeVault(records);
      for (const entry of targets) {
        log.record({
          op: 'revoke',
          origin: entry.origin,
          grantId: entry.grantId,
          usernameHash: hashUsername(entry.username),
          result: 'ok'
        });
      }
      return { operation: 'revoke', revoked: targets.length };
    });
  }

  async function resolve(grantId) {
    checkLayout();
    if (typeof grantId !== 'string' || !grantId) throw invalid('grantId must be a non-empty string');
    const entry = readGrants().find(grant => grant.grantId === grantId);
    if (!entry) throw missing(grantId);
    if (Date.parse(entry.expiresAt) <= now()) throw expired(entry);
    const key = await masterKey({ create: false });
    if (!key) throw unavailable(backend, 'The vault master key is missing');
    const payload = readVault().get(grantId);
    if (!payload) throw internal('The credential record is missing from the vault');
    let secret;
    try {
      secret = decryptSecret(key, payload, entry.origin, grantId);
    } catch (error) {
      if (error.code === codes.INTERNAL_ERROR) throw error;
      throw internal('The credential record could not be decrypted');
    }
    return { grant: publicGrant(entry), secret };
  }

  return {
    dir,
    vaultPath,
    grantsPath,
    auditPath,
    backend,
    status: () => queue(status),
    grant: args => queue(() => grant(args)),
    list: () => queue(list),
    revoke: args => queue(() => revoke(args)),
    resolve: id => queue(() => resolve(id))
  };
}

export { defaultTtlSeconds, minTtlSeconds, maxTtlSeconds, globalLimit, perOriginLimit };
