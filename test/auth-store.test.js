import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createAuthStore, normalizeOrigin } from '../src/auth/store.js';
import { createBackend, memoryBackend } from '../src/auth/vault.js';
import { auditLog } from '../src/auth/audit.js';
import { codes, statusFor } from '../src/errors.js';

const start = Date.parse('2026-12-11T00:00:00Z');

function fixture({ backend, audit, clock = { value: start }, ...options } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-auth-'));
  const store = createAuthStore({
    home,
    backend: backend ?? memoryBackend({ name: 'keychain' }),
    now: () => clock.value,
    audit,
    ...options
  });
  return {
    home,
    store,
    clock,
    authDir: join(home, 'auth'),
    cleanup: () => rmSync(home, { recursive: true, force: true })
  };
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function auditLines(store) {
  if (!existsSync(store.auditPath)) return [];
  return readFileSync(store.auditPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function assertCode(code) {
  return error => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    assert.equal(error.status, statusFor(code, error.status));
    return true;
  };
}

const grant = (store, overrides = {}) => store.grant({
  origin: 'https://mail.example.com',
  username: 'alice',
  secret: 'correct horse battery staple',
  label: 'mail',
  ...overrides
});

test('AC-A1 grant encrypts at rest with owner-only modes', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const result = await grant(f.store);

  assert.equal(result.operation, 'grant');
  assert.equal(result.backend, 'keychain');
  assert.equal(result.grant.origin, 'https://mail.example.com');
  assert.equal(result.grant.username, 'alice');
  assert.equal(result.grant.label, 'mail');
  assert.match(result.grant.grantId, /^g_[0-9a-f]{32}$/);
  assert.equal(result.grant.createdAt, new Date(start).toISOString());
  assert.equal(result.grant.expiresAt, new Date(start + 900_000).toISOString());

  assert.equal(mode(f.authDir), 0o700);
  for (const name of ['vault.enc', 'grants.json', 'audit.jsonl']) {
    assert.equal(mode(join(f.authDir, name)), 0o600, `${name} mode`);
  }

  const files = walk(f.authDir);
  assert.ok(files.length >= 3);
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    assert.ok(!text.includes('correct horse battery staple'), `secret leaked into ${path}`);
  }
  const vault = JSON.parse(readFileSync(f.store.vaultPath, 'utf8'));
  const payload = Buffer.from(vault.records[result.grant.grantId], 'base64url');
  assert.ok(payload.length > 12 + 16, 'nonce + ciphertext + tag');
  const key = Buffer.from(f.store.backend.peek(), 'base64url');
  assert.equal(key.length, 32);
});

test('AC-A1 rejects origins that are not a bare http(s) origin', async t => {
  const f = fixture();
  t.after(f.cleanup);
  for (const origin of [
    'example.com',
    'ftp://example.com',
    'https://user:pw@example.com',
    'https://example.com/login',
    'https://example.com/?next=1',
    'https://example.com/#top',
    ''
  ]) {
    await assert.rejects(grant(f.store, { origin }), assertCode(codes.INVALID_ARGS), origin);
  }
  assert.equal(normalizeOrigin('HTTPS://Example.COM:443/'), 'https://example.com');
  assert.equal(normalizeOrigin('http://example.com:8080'), 'http://example.com:8080');
  assert.equal(normalizeOrigin(' https://example.com '), 'https://example.com');
});

test('AC-A1 rejects loose permissions on the directory and files', async t => {
  const f = fixture();
  t.after(() => {
    try { chmodSync(f.authDir, 0o700); } catch {}
    f.cleanup();
  });
  mkdirSync(f.authDir, { recursive: true, mode: 0o755 });
  chmodSync(f.authDir, 0o755);
  await assert.rejects(grant(f.store), assertCode(codes.AUTH_PERMISSIONS));

  chmodSync(f.authDir, 0o700);
  await grant(f.store);
  chmodSync(f.store.grantsPath, 0o644);
  await assert.rejects(f.store.list(), assertCode(codes.AUTH_PERMISSIONS));
  await assert.rejects(f.store.status(), assertCode(codes.AUTH_PERMISSIONS));
});

test('AC-A1 reports an unwritable home as a permission error', async t => {
  if (process.getuid?.() === 0) {
    t.skip('root ignores directory modes');
    return;
  }
  const f = fixture();
  t.after(() => {
    try { chmodSync(f.home, 0o700); } catch {}
    f.cleanup();
  });
  chmodSync(f.home, 0o500);
  await assert.rejects(grant(f.store), assertCode(codes.AUTH_PERMISSIONS));
});

test('AC-A2 status and list report metadata only and never the secret', async t => {
  const f = fixture();
  t.after(f.cleanup);

  assert.equal(existsSync(f.authDir), false, 'status must not create the vault');
  const fresh = await f.store.status();
  assert.deepEqual(fresh, {
    operation: 'status',
    backend: 'keychain',
    vaultReady: true,
    grantCount: 0,
    auditPath: join(f.authDir, 'audit.jsonl')
  });

  const created = await grant(f.store);
  const status = await f.store.status();
  assert.equal(status.vaultReady, true);
  assert.equal(status.grantCount, 1);

  const listed = (await f.store.list());
  assert.equal(listed.operation, 'list');
  assert.equal(listed.grants.length, 1);
  assert.deepEqual(Object.keys(listed.grants[0]).sort(),
    ['createdAt', 'expired', 'expiresAt', 'grantId', 'label', 'origin', 'username']);
  assert.equal(listed.grants[0].expired, false);
  assert.equal(listed.grants[0].grantId, created.grant.grantId);
  const text = JSON.stringify(listed) + JSON.stringify(status) + JSON.stringify(created);
  assert.ok(!text.includes('correct horse battery staple'));
  assert.ok(!text.includes('cipher'));
});

test('AC-A2 status reports an unavailable backend without throwing', async t => {
  const backend = {
    name: 'keychain',
    async available() { return false; },
    async get() { throw new Error('no'); },
    async set() { throw new Error('no'); },
    async delete() { throw new Error('no'); }
  };
  const f = fixture({ backend });
  t.after(f.cleanup);
  const status = await f.store.status();
  assert.equal(status.backend, 'keychain');
  assert.equal(status.vaultReady, false);
  assert.equal(status.grantCount, 0);
});

test('AC-A3 revoke removes the grant by id and by origin', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const first = await grant(f.store);
  await grant(f.store, { origin: 'https://calendar.example.com' });

  assert.deepEqual(await f.store.revoke({ grantId: first.grant.grantId }), { operation: 'revoke', revoked: 1 });
  assert.equal((await f.store.list()).grants.length, 1);
  await assert.rejects(f.store.resolve(first.grant.grantId), assertCode(codes.AUTH_GRANT_MISSING));

  assert.deepEqual(await f.store.revoke({ origin: 'https://calendar.example.com' }), { operation: 'revoke', revoked: 1 });
  assert.deepEqual((await f.store.list()).grants, []);
  assert.deepEqual(await f.store.revoke({ grantId: 'nope' }), { operation: 'revoke', revoked: 0 });
  await assert.rejects(f.store.revoke({}), assertCode(codes.INVALID_ARGS));
});

test('AC-A3 concurrent revoke and resolve leave no half-revoked grant', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store);
  const results = await Promise.allSettled([
    f.store.revoke({ grantId: created.grant.grantId }),
    f.store.resolve(created.grant.grantId)
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, codes.AUTH_GRANT_MISSING);
  assert.deepEqual((await f.store.list()).grants, []);
});

test('AC-A4 regrant replaces the previous grant and audits grant_replaced', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const first = await grant(f.store, { secret: 'old-secret' });
  const second = await grant(f.store, { secret: 'new-secret' });
  assert.notEqual(first.grant.grantId, second.grant.grantId);
  assert.equal((await f.store.list()).grants.length, 1);
  await assert.rejects(f.store.resolve(first.grant.grantId), assertCode(codes.AUTH_GRANT_MISSING));
  const resolved = await f.store.resolve(second.grant.grantId);
  assert.equal(resolved.secret, 'new-secret');

  const ops = auditLines(f.store).map(line => line.op);
  assert.deepEqual(ops, ['grant', 'grant_replaced']);
});

test('AC-A4 concurrent grants for the same origin leave exactly one grant', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const [first, second] = await Promise.all([grant(f.store, { secret: 'one' }), grant(f.store, { secret: 'two' })]);
  const listed = (await f.store.list()).grants;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].grantId, second.grant.grantId);
  await assert.rejects(f.store.resolve(first.grant.grantId), assertCode(codes.AUTH_GRANT_MISSING));
  assert.equal((await f.store.resolve(second.grant.grantId)).secret, 'two');
  assert.equal(auditLines(f.store).filter(line => line.op === 'grant_replaced').length, 1);
});

test('AC-A4 AAD binds the ciphertext to its origin and grant id', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store);
  const id = created.grant.grantId;
  const vault = JSON.parse(readFileSync(f.store.vaultPath, 'utf8'));
  const grants = JSON.parse(readFileSync(f.store.grantsPath, 'utf8'));
  const source = grants.grants.find(entry => entry.grantId === id);

  // Same origin, different grant id: only the grant-id half of the AAD can catch this.
  const forgedId = `g_${'0'.repeat(32)}`;
  vault.records[forgedId] = vault.records[id];
  writeFileSync(f.store.vaultPath, JSON.stringify(vault));
  grants.grants.push({ ...source, grantId: forgedId, username: 'bob' });
  writeFileSync(f.store.grantsPath, JSON.stringify(grants));
  await assert.rejects(f.store.resolve(forgedId), assertCode(codes.INTERNAL_ERROR));

  // Cross-origin copy through a forged grant record fails as well.
  const otherId = `g_${'1'.repeat(32)}`;
  vault.records[otherId] = vault.records[id];
  writeFileSync(f.store.vaultPath, JSON.stringify(vault));
  grants.grants.push({ ...source, grantId: otherId, origin: 'https://third.example.com' });
  writeFileSync(f.store.grantsPath, JSON.stringify(grants));
  await assert.rejects(f.store.resolve(otherId), assertCode(codes.INTERNAL_ERROR));

  // The untouched grant still decrypts: the failure is the binding, not the key.
  assert.equal((await f.store.resolve(id)).secret, 'correct horse battery staple');
});

test('AC-A5 an unavailable backend fails closed without writing plaintext', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const backend = {
    name: 'keychain',
    async available() { return false; },
    async get() { throw new Error('no'); },
    async set() { throw new Error('no'); },
    async delete() { throw new Error('no'); }
  };
  const store = createAuthStore({ home: f.home, backend, now: () => start });
  await assert.rejects(grant(store), assertCode(codes.AUTH_BACKEND_UNAVAILABLE));
  assert.equal(existsSync(join(f.home, 'auth')), false);
  for (const path of walk(f.home)) {
    assert.ok(!readFileSync(path, 'utf8').includes('correct horse battery staple'));
  }
});

test('AC-A5 a lost master key fails closed and status reports it', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store);
  await f.store.backend.delete();
  await assert.rejects(f.store.resolve(created.grant.grantId), assertCode(codes.AUTH_BACKEND_UNAVAILABLE));
  const status = await f.store.status();
  assert.equal(status.vaultReady, false);
  assert.equal(status.grantCount, 1);
  // The ciphertext stays on disk but is useless without the key.
  assert.ok(existsSync(f.store.vaultPath));
});

test('AC-A5 a backend read failure is surfaced as unavailable', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await grant(f.store);
  f.store.backend.get = async () => { throw new Error('keychain locked'); };
  await assert.rejects(f.store.resolve((await f.store.list()).grants[0].grantId), assertCode(codes.AUTH_BACKEND_UNAVAILABLE));
});

test('AC-A5 unsupported platforms report no vault instead of falling back', async t => {
  const backend = createBackend({ platform: 'win32', env: {} });
  const f = fixture({ backend });
  t.after(f.cleanup);
  const status = await f.store.status();
  assert.equal(status.backend, 'unsupported');
  assert.equal(status.vaultReady, false);
  await assert.rejects(grant(f.store), assertCode(codes.AUTH_BACKEND_UNAVAILABLE));
});

test('AC-A5 status probes a backend that exists but fails instead of reporting ready', async t => {
  const backend = memoryBackend({ name: 'keychain' });
  backend.get = async () => { throw new Error('keychain locked'); };
  const f = fixture({ backend });
  t.after(f.cleanup);
  // An empty vault with a broken keychain must not look ready: status has to probe, not
  // only ask whether the binary exists.
  assert.equal((await f.store.status()).vaultReady, false);
  await assert.rejects(grant(f.store), error => {
    assert.equal(error.code, codes.AUTH_BACKEND_UNAVAILABLE);
    assert.equal(error.details.backend, 'keychain');
    return true;
  });
  assert.equal(existsSync(f.store.vaultPath), false);
  assert.equal(existsSync(f.store.grantsPath), false);
});

test('AC-A5 status is not ready when metadata outlives its vault record', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store);
  writeFileSync(f.store.vaultPath, JSON.stringify({ version: 1, records: {} }), { mode: 0o600 });
  assert.equal((await f.store.status()).vaultReady, false);
  await assert.rejects(f.store.resolve(created.grant.grantId), assertCode(codes.INTERNAL_ERROR));
});

test('N-2 the audit log mode is checked before it is read or appended', async t => {
  const f = fixture();
  t.after(f.cleanup);
  mkdirSync(f.authDir, { recursive: true, mode: 0o700 });
  const path = join(f.authDir, 'audit.jsonl');
  writeFileSync(path, '{"at":"2026-12-10T00:00:00.000Z","event":"grant"}\n', { mode: 0o644 });
  chmodSync(path, 0o644);
  // Constructing the log must not read the file; the first record refuses it.
  const log = auditLog({ path, now: () => start });
  assert.throws(() => log.record({ event: 'grant' }), assertCode(codes.AUTH_PERMISSIONS));
  assert.equal(readFileSync(path, 'utf8').includes('"event":"grant"'), true);
  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 1);
});

test('N-1 concurrent grants from separate store instances keep every grant', async t => {
  const backend = memoryBackend({ name: 'keychain' });
  const f = fixture({ backend });
  t.after(f.cleanup);
  const second = createAuthStore({ home: f.home, backend, now: () => start });
  const origins = Array.from({ length: 8 }, (_, index) => `https://site${index}.example.com`);
  const results = await Promise.allSettled(
    origins.map((origin, index) => (index % 2 === 0 ? f.store : second).grant({
      origin,
      username: `user${index}`,
      secret: `secret-${index}`
    }))
  );
  const failed = results.filter(result => result.status === 'rejected');
  assert.equal(failed.length, 0, failed.map(result => result.reason?.message).join('; '));
  const listed = (await f.store.list()).grants;
  assert.equal(listed.length, origins.length);
  for (const entry of listed) {
    const record = await f.store.resolve(entry.grantId);
    assert.equal(record.grant.origin, entry.origin);
    assert.equal(record.secret, `secret-${origins.indexOf(entry.origin)}`);
  }
});

test('N-1 a live owner is never stolen by mtime, a dead pid is reclaimed', async t => {
  const f = fixture({ lockWaitMs: 40 });
  t.after(f.cleanup);
  mkdirSync(f.authDir, { recursive: true, mode: 0o700 });
  const lockPath = join(f.authDir, 'store.lock');
  // A live pid with an ancient mtime is a slow grant, not a stale lock: stealing it is the
  // exact bug where the slow writer's grant was silently overwritten later.
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other', host: hostname(), at: '2020-01-01T00:00:00.000Z' }), { mode: 0o600 });
  const past = new Date(Date.now() - 60_000);
  utimesSync(lockPath, past, past);
  await assert.rejects(grant(f.store), error => {
    assert.equal(error.code, codes.CONFLICT);
    assert.equal(error.status, 409);
    assert.equal(error.details.lock, 'store.lock');
    return true;
  });
  assert.equal(existsSync(f.store.grantsPath), false);
  assert.equal(existsSync(join(f.authDir, 'store.lock.reclaim')), false);

  // A crashed owner leaves a live-looking mtime but a dead pid: reclaim immediately.
  const dead = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, token: 'gone', host: hostname(), at: new Date().toISOString() }), { mode: 0o600 });
  await grant(f.store);
  assert.equal((await f.store.list()).grants.length, 1);
  assert.equal(existsSync(lockPath), false);
});

test('N-1 a slow backend in two processes serializes instead of losing a grant', async t => {
  const f = fixture({ backend: memoryBackend({ name: 'keychain' }) });
  t.after(f.cleanup);
  const bin = join(f.home, 'bin');
  const keyFile = join(f.home, 'key.txt');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const fake = join(bin, 'security');
  writeFileSync(fake, `#!/bin/sh
set -u
cmd="$1"; shift
case "$cmd" in
  find-generic-password)
    if [ -f "$FAKE_KEYCHAIN_FILE" ]; then cat "$FAKE_KEYCHAIN_FILE"; else exit 44; fi
    ;;
  add-generic-password)
    sleep "$FAKE_KEYCHAIN_SLEEP"
    while [ $# -gt 0 ]; do
      if [ "$1" = "-w" ]; then shift; printf '%s' "$1" > "$FAKE_KEYCHAIN_FILE"; fi
      shift
    done
    ;;
  delete-generic-password)
    rm -f "$FAKE_KEYCHAIN_FILE"
    ;;
  *)
    exit 1
    ;;
esac
`, { mode: 0o755 });

  const storeUrl = new URL('../src/auth/store.js', import.meta.url).href;
  const vaultUrl = new URL('../src/auth/vault.js', import.meta.url).href;
  const script = join(f.home, 'grant.mjs');
  writeFileSync(script, `import { createAuthStore } from ${JSON.stringify(storeUrl)};
import { keychainBackend } from ${JSON.stringify(vaultUrl)};
const [origin, username, secret] = process.argv.slice(2);
const store = createAuthStore({
  home: process.env.TAB_FERRE_HOME,
  backend: keychainBackend(),
  lockStaleMs: 400,
  lockWaitMs: 8000,
  heartbeatMs: 100
});
const result = await store.grant({ origin, username, secret });
console.log(JSON.stringify(result.grant));
`);

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TAB_FERRE_HOME: f.home,
    TAB_FERRE_VAULT_BACKEND: 'keychain',
    FAKE_KEYCHAIN_FILE: keyFile,
    FAKE_KEYCHAIN_SLEEP: '1.2'
  };
  const run = (origin, index) => new Promise(resolve => {
    const child = spawn(process.execPath, [script, origin, `user${index}`, `secret-${index}`], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  const origins = ['https://slow-a.example.com', 'https://slow-b.example.com'];
  const [first, second] = await Promise.all([run(origins[0], 0), run(origins[1], 1)]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);

  // The parent reads the one master key the slow child wrote, so both grants must decrypt.
  const shared = memoryBackend({ name: 'keychain', value: readFileSync(keyFile, 'utf8') });
  const reader = createAuthStore({ home: f.home, backend: shared, now: () => start });
  const listed = (await reader.list()).grants;
  assert.deepEqual(listed.map(entry => entry.origin).sort(), [...origins].sort());
  for (const entry of listed) {
    const expected = `secret-${origins.indexOf(entry.origin)}`;
    assert.equal((await reader.resolve(entry.grantId)).secret, expected);
  }
  assert.equal(existsSync(join(f.authDir, 'store.lock')), false);
  assert.equal(existsSync(join(f.authDir, 'store.lock.reclaim')), false);
});

test('AC-A6 ttl defaults to 900 and accepts the 60..3600 bounds', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await grant(f.store, { ttlSeconds: 60 });
  await grant(f.store, { origin: 'https://a.example.com', ttlSeconds: 3600 });
  const [short, long] = (await f.store.list()).grants;
  assert.equal(Date.parse(short.expiresAt) - Date.parse(short.createdAt), 60_000);
  assert.equal(Date.parse(long.expiresAt) - Date.parse(long.createdAt), 3_600_000);
  for (const ttlSeconds of [59, 3601, 0, -1, 900.5, '900', null]) {
    await assert.rejects(
      grant(f.store, { origin: 'https://other.example.com', ttlSeconds }),
      assertCode(codes.INVALID_ARGS), String(ttlSeconds));
  }
});

test('AC-A6 expiry is exact and expired grants stay listed and revocable', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store, { ttlSeconds: 60 });
  f.clock.value = start + 59_999;
  assert.equal((await f.store.resolve(created.grant.grantId)).secret, 'correct horse battery staple');
  f.clock.value = start + 60_000;
  await assert.rejects(f.store.resolve(created.grant.grantId), assertCode(codes.AUTH_GRANT_EXPIRED));
  const listed = (await f.store.list()).grants;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].expired, true);
  assert.equal((await f.store.revoke({ grantId: created.grant.grantId })).revoked, 1);
});

test('AC-A6 corrupt vault or metadata fails closed', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store);
  writeFileSync(f.store.vaultPath, 'not json');
  await assert.rejects(f.store.resolve(created.grant.grantId), assertCode(codes.INTERNAL_ERROR));

  writeFileSync(f.store.grantsPath, '{');
  await assert.rejects(f.store.list(), assertCode(codes.INTERNAL_ERROR));
  await assert.rejects(f.store.status(), assertCode(codes.INTERNAL_ERROR));

  writeFileSync(f.store.grantsPath, JSON.stringify({ version: 1, grants: [{ grantId: created.grant.grantId }] }));
  await assert.rejects(f.store.resolve(created.grant.grantId), assertCode(codes.INTERNAL_ERROR));
});

test('limits: one effective grant per origin and 20 overall', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await grant(f.store);
  await assert.rejects(
    grant(f.store, { username: 'bob' }),
    error => {
      assert.equal(error.code, codes.AUTH_LIMIT);
      assert.equal(error.details.limit, 1);
      return true;
    });

  for (let index = 0; index < 19; index += 1) {
    await grant(f.store, { origin: `https://site${index}.example.com` });
  }
  assert.equal((await f.store.list()).grants.length, 20);
  await assert.rejects(
    grant(f.store, { origin: 'https://overflow.example.com' }),
    error => {
      assert.equal(error.code, codes.AUTH_LIMIT);
      assert.equal(error.details.limit, 20);
      return true;
    });

  await f.store.revoke({ origin: 'https://site0.example.com' });
  await grant(f.store, { origin: 'https://overflow.example.com' });
  assert.equal((await f.store.list()).grants.length, 20);
});

test('limits: expired grants do not hold a slot but cannot shadow an active one', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await grant(f.store, { ttlSeconds: 60 });
  f.clock.value = start + 61_000;
  await grant(f.store, { username: 'bob', ttlSeconds: 900 });
  assert.equal((await f.store.list()).grants.length, 2);
  // The expired alice grant is replaced, but bob's live grant still owns the origin.
  await assert.rejects(grant(f.store, { ttlSeconds: 900 }), assertCode(codes.AUTH_LIMIT));
  assert.equal((await f.store.list()).grants.length, 2);
});

test('audit records hashed usernames and never the secret', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await grant(f.store);
  await f.store.revoke({ grantId: created.grant.grantId });
  const lines = auditLines(f.store);
  assert.deepEqual(lines.map(line => line.op), ['grant', 'revoke']);
  for (const line of lines) {
    assert.equal(line.origin, 'https://mail.example.com');
    assert.equal(line.grantId, created.grant.grantId);
    assert.equal(line.usernameHash, createHash('sha256').update('alice').digest('hex').slice(0, 16));
    assert.equal(line.result, 'ok');
    assert.ok(!('username' in line));
  }
  const text = readFileSync(f.store.auditPath, 'utf8');
  assert.ok(!text.includes('alice'));
  assert.ok(!text.includes('correct horse battery staple'));
});

test('audit rotates on line count, on age, and keeps three archives', async t => {
  const lines = fixture({ audit: { maxLines: 3 } });
  t.after(lines.cleanup);
  for (let index = 0; index < 4; index += 1) {
    await grant(lines.store, { origin: `https://line${index}.example.com` });
  }
  assert.equal(auditLines(lines.store).length, 1);
  assert.equal(readFileSync(`${lines.store.auditPath}.1.jsonl`, 'utf8').trim().split('\n').length, 3);

  const aged = fixture({ audit: { retentionMs: 1000 } });
  t.after(aged.cleanup);
  await grant(aged.store);
  aged.clock.value = start + 2000;
  await grant(aged.store, { origin: 'https://aged.example.com' });
  assert.ok(existsSync(`${aged.store.auditPath}.1.jsonl`));

  const kept = fixture({ audit: { maxLines: 1 } });
  t.after(kept.cleanup);
  for (let index = 0; index < 6; index += 1) {
    await grant(kept.store, { origin: `https://keep${index}.example.com` });
  }
  for (const suffix of ['1', '2', '3']) {
    assert.ok(existsSync(`${kept.store.auditPath}.${suffix}.jsonl`), `archive ${suffix}`);
  }
  assert.equal(existsSync(`${kept.store.auditPath}.4.jsonl`), false);
});

test('concurrent grants on distinct origins all persist', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const created = await Promise.all(
    Array.from({ length: 5 }, (_, index) => grant(f.store, { origin: `https://many${index}.example.com` }))
  );
  assert.equal(new Set(created.map(entry => entry.grant.grantId)).size, 5);
  assert.equal((await f.store.list()).grants.length, 5);
  for (const entry of created) {
    assert.equal((await f.store.resolve(entry.grant.grantId)).secret, 'correct horse battery staple');
  }
});

test('grant input validation is strict', async t => {
  const f = fixture();
  t.after(f.cleanup);
  for (const overrides of [
    { username: '' },
    { username: '  ' },
    { username: 'a'.repeat(257) },
    { username: 'ali\nce' },
    { secret: '' },
    { secret: 42 },
    { secret: 'x'.repeat(4097) },
    { label: 'l'.repeat(65) },
    { label: 'la\tbel' }
  ]) {
    await assert.rejects(grant(f.store, overrides), assertCode(codes.INVALID_ARGS), JSON.stringify(overrides).slice(0, 40));
  }
  await grant(f.store, { username: '  alice  ', label: '  mail  ' });
  const [listed] = (await f.store.list()).grants;
  assert.equal(listed.username, 'alice');
  assert.equal(listed.label, 'mail');
});
