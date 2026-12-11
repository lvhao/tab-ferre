import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';
import { createAuthStore } from '../src/auth/store.js';
import { memoryBackend } from '../src/auth/vault.js';
import { codes } from '../src/errors.js';
import { redactSecretFill } from '../src/redact.js';

const owner = 'agent-secret';
const secret = 's3cr3t-Value-42';
const origin = 'https://mail.example.com';

function memoryArchive() {
  const sessions = new Map();
  return {
    get(id) { return sessions.get(id); },
    all() { return [...sessions.values()]; },
    save(session) { sessions.set(session.id, session); },
    log(session, action, outcome = 'ok') {
      session.logs.push({ at: 1, action, outcome });
      this.save(session);
    },
    prune() {}
  };
}

function fakeBridge(reply) {
  const calls = [];
  return {
    ws: {},
    timeoutMs: 5000,
    calls,
    snapshot() {},
    async call(session, action, args = {}) {
      calls.push({ session, action, args: { ...args } });
      if (action === 'open') return { mode: 'agent', windowId: 1 };
      if (action === 'snapshot') return { nodes: [] };
      if (action === 'secret_fill')
        return typeof reply === 'function' ? reply(args) : (reply ?? { filled: true, submitted: args.submit === true });
      return { ok: true };
    }
  };
}

function fixture({ url = `${origin}/inbox`, reply } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-secret-fill-'));
  let clock = Date.parse('2026-12-11T10:00:00Z');
  const auth = createAuthStore({ home, backend: memoryBackend({ name: 'keychain' }), now: () => clock });
  const bridge = fakeBridge(reply);
  const workspace = createWorkspace({
    bridge, archive: memoryArchive(), policy: lifecyclePolicy(), auth, now: () => clock
  });
  return {
    home, auth, bridge, workspace,
    now: () => clock,
    advance: ms => { clock += ms; },
    cleanup: () => rmSync(home, { recursive: true, force: true })
  };
}

async function open(f, url = `${origin}/inbox`) {
  return f.workspace.open(owner, { url }, f.now());
}

async function granted(f, fields = {}) {
  const { grant } = await f.auth.grant({
    origin, username: 'alice', secret, label: 'mail', ...fields
  });
  return grant;
}

function auditLines(f) {
  try {
    return readFileSync(f.auth.auditPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch { return []; }
}

test('a same-origin grant fills the password field once and returns no secret', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f);

  const result = await f.workspace.perform({ owner }, session.id, 'secret_fill', {
    ref: 'e7', grantId: grant.grantId, submit: true
  }, { now: f.now() });

  assert.deepEqual(result, {
    filled: true, submitted: true, ref: 'e7', origin,
    challenge: { tier: 0, kinds: [] }
  });
  const sent = f.bridge.calls.find(call => call.action === 'secret_fill');
  assert.equal(sent.args.value, secret);
  assert.equal(sent.args.submit, true);
  assert.match(sent.args.fillToken, /^[0-9a-f-]{36}$/);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(auditLines(f)).includes(secret));
  const fillLine = auditLines(f).find(line => line.op === 'secret_fill');
  assert.equal(fillLine.result, 'ok');
  assert.equal(fillLine.grantId, grant.grantId);
});

test('extra extension fields never widen the public result', async t => {
  const f = fixture({ reply: { filled: true, value: secret, fillToken: 'tok', password: secret } });
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f);
  const result = await f.workspace.perform({ owner }, session.id, 'secret_fill', {
    ref: 'e1', grantId: grant.grantId
  }, { now: f.now() });
  assert.deepEqual(Object.keys(result).sort(), ['challenge', 'filled', 'origin', 'ref', 'submitted']);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('a token bucket reply surfaces the challenge tier without the secret', async t => {
  const f = fixture({ reply: { filled: true, challenge: ['captcha', 'mfa'] } });
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f);
  const result = await f.workspace.perform({ owner }, session.id, 'secret_fill', {
    ref: 'e1', grantId: grant.grantId
  }, { now: f.now() });
  assert.deepEqual(result.challenge, { tier: 2, kinds: ['captcha', 'mfa'] });
  assert.equal(result.submitted, false);
});

test('a grant for another origin is refused before anything reaches the page', async t => {
  const f = fixture({ url: 'https://other.example.net/login' });
  t.after(f.cleanup);
  const session = await open(f, 'https://other.example.net/login');
  const grant = await granted(f);

  await assert.rejects(
    f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: grant.grantId }, { now: f.now() }),
    error => error.code === codes.AUTH_ORIGIN_MISMATCH && error.status === 403
  );
  assert.equal(f.bridge.calls.some(call => call.action === 'secret_fill'), false);
  assert.deepEqual(auditLines(f).at(-1).reason, codes.AUTH_ORIGIN_MISMATCH);
  assert.ok(!JSON.stringify(auditLines(f)).includes(secret));
});

test('an expired grant is refused and audited', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f, { ttlSeconds: 60 });
  f.advance(61_000);

  await assert.rejects(
    f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: grant.grantId }, { now: f.now() }),
    error => error.code === codes.AUTH_GRANT_EXPIRED
  );
  assert.equal(f.bridge.calls.some(call => call.action === 'secret_fill'), false);
  assert.equal(auditLines(f).at(-1).result, 'failed');
  assert.equal(auditLines(f).at(-1).reason, codes.AUTH_GRANT_EXPIRED);
});

test('an unknown grant id is refused without touching the page', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const session = await open(f);
  await granted(f);
  await assert.rejects(
    f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: 'g_missing' }, { now: f.now() }),
    error => error.code === codes.AUTH_GRANT_MISSING
  );
  assert.equal(f.bridge.calls.some(call => call.action === 'secret_fill'), false);
});

test('a failing fill is not retried and the session stays usable', async t => {
  const stale = Object.assign(new Error('Stale or disabled ref; take a fresh snapshot'), { code: codes.STALE_REF });
  const f = fixture({ reply: () => { throw stale; } });
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f);

  await assert.rejects(
    f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: grant.grantId }, { now: f.now() }),
    error => error.code === codes.STALE_REF
  );
  assert.equal(f.bridge.calls.filter(call => call.action === 'secret_fill').length, 1);
  assert.deepEqual(auditLines(f).at(-1).reason, codes.STALE_REF);
  const inspected = await f.workspace.inspect({ owner }, session.id);
  assert.notEqual(inspected.mode, 'closed');
});

test('two concurrent fills on one session are serialized by the busy gate', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ reply: async () => { await gate; return { filled: true }; } });
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f);

  const first = f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: grant.grantId }, { now: f.now() });
  await assert.rejects(
    f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e2', grantId: grant.grantId }, { now: f.now() }),
    error => error.code === codes.TAB_BUSY
  );
  release();
  await first;
  assert.equal(f.bridge.calls.filter(call => call.action === 'secret_fill').length, 1);
});

test('every fill carries a distinct one-time token', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const session = await open(f);
  const grant = await granted(f);
  await f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: grant.grantId }, { now: f.now() });
  await f.workspace.perform({ owner }, session.id, 'secret_fill', { ref: 'e1', grantId: grant.grantId }, { now: f.now() });
  const tokens = f.bridge.calls.filter(call => call.action === 'secret_fill').map(call => call.args.fillToken);
  assert.equal(tokens.length, 2);
  assert.notEqual(tokens[0], tokens[1]);
});

test('the redactor masks value, password and secret assignments', () => {
  const raw = 'fill value=s3cr3t-Value-42 password=abc secret:"xyz"';
  const masked = redactSecretFill(raw);
  for (const part of [secret, 'abc', 'xyz']) assert.ok(!masked.includes(part), masked);
  assert.match(masked, /value=redacted/);
});
