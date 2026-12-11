import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callTool, toolList } from '../src/mcp.js';
import { createAuthStore } from '../src/auth/store.js';
import { memoryBackend } from '../src/auth/vault.js';
import { codes } from '../src/errors.js';

const active = new Set(toolList('full').map(tool => tool.name));
const secret = 'vault-test-secret';

function fixture({ backend } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-auth-tool-'));
  const auth = createAuthStore({ home, backend: backend ?? memoryBackend({ name: 'keychain' }) });
  return { home, auth, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function stub() {
  const calls = [];
  return {
    calls,
    invoke: async (action, session, args) => {
      calls.push({ action, session, args });
      throw new Error('the credential vault must not reach the host');
    }
  };
}

function call(auth, args, invoke = stub().invoke) {
  return callTool(active, invoke, 'tab_ferre_auth', args, { auth });
}

function body(response) {
  return JSON.parse(response.content[0].text);
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

test('the auth tool grants, lists, revokes and never calls the host', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const { calls, invoke } = stub();

  const granted = await call(f.auth, {
    operation: 'grant',
    origin: 'https://mail.example.com',
    username: 'alice',
    secret,
    label: 'mail'
  }, invoke);
  assert.equal(granted.isError, undefined);
  const grant = body(granted);
  assert.equal(grant.operation, 'grant');
  assert.equal(grant.backend, 'keychain');
  assert.match(grant.grant.grantId, /^g_[0-9a-f]{32}$/);
  assert.equal(grant.grant.origin, 'https://mail.example.com');
  assert.ok(!granted.content[0].text.includes(secret));

  const listed = await call(f.auth, { operation: 'list' }, invoke);
  assert.equal(listed.isError, undefined);
  const list = body(listed);
  assert.equal(list.grants.length, 1);
  assert.ok(!('secret' in list.grants[0]));
  assert.ok(!JSON.stringify(list).includes(secret));

  const status = body(await call(f.auth, { operation: 'status' }, invoke));
  assert.equal(status.backend, 'keychain');
  assert.equal(status.vaultReady, true);
  assert.equal(status.grantCount, 1);
  assert.equal(status.auditPath, join(f.home, 'auth', 'audit.jsonl'));

  const revoked = body(await call(f.auth, { operation: 'revoke', grantId: grant.grant.grantId }, invoke));
  assert.deepEqual(revoked, { operation: 'revoke', revoked: 1 });
  assert.deepEqual(body(await call(f.auth, { operation: 'list' }, invoke)).grants, []);
  await assert.rejects(f.auth.resolve(grant.grant.grantId), error => error.code === codes.AUTH_GRANT_MISSING);
  assert.equal(calls.length, 0);
});

test('the auth tool never writes the secret to disk', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await call(f.auth, { operation: 'grant', origin: 'https://mail.example.com', username: 'alice', secret });
  const files = walk(f.home);
  assert.ok(files.length >= 3);
  for (const path of files) {
    assert.ok(!readFileSync(path, 'utf8').includes(secret), `secret leaked into ${path}`);
  }
});

test('the auth tool validates arguments before touching the vault', async t => {
  const f = fixture();
  t.after(f.cleanup);

  const missing = await call(f.auth, {});
  assert.equal(missing.isError, true);
  assert.equal(body(missing).code, codes.INVALID_REQUEST);

  const unknown = await call(f.auth, { operation: 'steal' });
  assert.equal(unknown.isError, true);
  assert.equal(body(unknown).code, codes.INVALID_REQUEST);

  const wrongType = await call(f.auth, { operation: 'revoke', grantId: 42 });
  assert.equal(wrongType.isError, true);
  assert.equal(body(wrongType).code, codes.INVALID_REQUEST);

  const cases = [
    { operation: 'grant', origin: 'https://mail.example.com', username: 'alice', secret, ttlSeconds: 59 },
    { operation: 'grant', origin: 'https://mail.example.com', username: 'alice', secret, ttlSeconds: 3601 },
    { operation: 'grant', origin: 'https://mail.example.com/path', username: 'alice', secret },
    { operation: 'grant', origin: 'ftp://mail.example.com', username: 'alice', secret },
    { operation: 'grant', origin: 'https://mail.example.com', secret },
    { operation: 'grant', origin: 'https://mail.example.com', username: 'alice' },
    { operation: 'revoke', origin: 'not a url' },
    { operation: 'revoke' }
  ];
  for (const args of cases) {
    const response = await call(f.auth, args);
    assert.equal(response.isError, true, JSON.stringify(args));
    assert.equal(body(response).code, codes.INVALID_ARGS, JSON.stringify(args));
  }
  assert.deepEqual((await f.auth.list()).grants, []);
});

test('the auth tool reports backend failures without throwing', async t => {
  const backend = {
    name: 'keychain',
    async available() { return false; },
    async get() { throw new Error('no keychain'); },
    async set() { throw new Error('no keychain'); },
    async delete() { throw new Error('no keychain'); }
  };
  const f = fixture({ backend });
  t.after(f.cleanup);

  const status = body(await call(f.auth, { operation: 'status' }));
  assert.equal(status.vaultReady, false);

  const granted = await call(f.auth, {
    operation: 'grant',
    origin: 'https://mail.example.com',
    username: 'alice',
    secret
  });
  assert.equal(granted.isError, true);
  const error = body(granted);
  assert.equal(error.code, codes.AUTH_BACKEND_UNAVAILABLE);
  assert.ok(!granted.content[0].text.includes(secret));
});

test('help exposes the auth schema and the core profile carries it', async () => {
  const detail = body(await callTool(active, stub().invoke, 'tab_ferre_help', { tool: 'tab_ferre_auth' }));
  assert.equal(detail.name, 'tab_ferre_auth');
  assert.deepEqual(detail.inputSchema.properties.operation.enum, ['status', 'grant', 'list', 'revoke']);
  assert.deepEqual(detail.inputSchema.required, ['operation']);
  assert.ok(toolList('core').some(tool => tool.name === 'tab_ferre_auth'));
  assert.ok(toolList('full').some(tool => tool.name === 'tab_ferre_auth'));
});

test('auth is not part of perform or the action inputs', async () => {
  const { inputs } = await import('../src/actions.js');
  assert.equal(Object.hasOwn(inputs, 'auth'), false);
  assert.equal(Object.hasOwn(inputs, 'secret_fill'), false);
});
