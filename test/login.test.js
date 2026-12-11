import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const owner = 'agent-login';
const origin = 'https://app.example.com';

function memoryArchive() {
  const sessions = new Map();
  return {
    get(id) { return sessions.get(id); },
    all() { return [...sessions.values()]; },
    save(session) { sessions.set(session.id, session); },
    log(session, action, outcome = 'ok') { session.logs.push({ at: 1, action, outcome }); this.save(session); },
    prune() {}
  };
}

function fixture({ login, states = [] } = {}) {
  let clock = Date.parse('2026-12-11T10:00:00Z');
  const calls = [];
  const queue = [...states];
  const bridge = {
    ws: {},
    timeoutMs: 5000,
    calls,
    snapshot() {},
    async call(session, action, args = {}) {
      calls.push({ session, action, args: { ...args }, at: clock });
      if (action === 'open') return { mode: 'agent', windowId: 1 };
      if (action === 'snapshot') return { nodes: [] };
      if (action === 'login') return login ?? {
        document: 'document-1', title: 'Sign in', url: `${origin}/login`, frame: 'frame-1',
        nodes: [], truncated: false,
        forms: [{
          formRef: 'form-1', origin, usernameRef: 'u1', passwordRef: 'p1', submitRef: 's1',
          method: 'post', confidence: 0.99, iframe: false,
          frame: 'frame-1', formIndex: 0, hasForm: true
        }],
        challenge: { tier: 0, kinds: [] }
      };
      if (action === 'login_state') return queue.length > 1 ? queue.shift() : queue[0];
      return { ok: true };
    }
  };
  const workspace = createWorkspace({
    bridge, archive: memoryArchive(), policy: lifecyclePolicy(), now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; }
  });
  return { workspace, bridge, calls, now: () => clock, advance: milliseconds => { clock += milliseconds; } };
}

async function open(f) {
  return f.workspace.open(owner, { url: `${origin}/login` }, f.now());
}

test('login publishes one snapshot id and hides host-only form fields', async context => {
  const f = fixture();
  const session = await open(f);
  const result = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  assert.match(result.snapshotId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.forms, [{
    formRef: 'form-1', origin, usernameRef: 'u1', passwordRef: 'p1', submitRef: 's1',
    method: 'post', confidence: 0.99, iframe: false
  }]);
  assert.deepEqual(result.challenge, { tier: 0, kinds: [] });
  assert.equal(f.calls.filter(call => call.action === 'login').length, 1);
});

test('AC-C1: login_result accepts the snapshot id from login and reports success', async context => {
  const f = fixture({
    states: [{
      url: `${origin}/home`, urlChanged: true, passwordPresent: false,
      formPresent: false, formGone: true, errorSignal: false,
      challenge: { tier: 0, kinds: [] }
    }]
  });
  const session = await open(f);
  const login = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId
  }, { now: f.now() });
  assert.equal(result.result, 'success');
  assert.deepEqual(result.signals, ['password_field_gone', 'url_changed', 'form_gone']);
  assert.equal(result.url, `${origin}/home`);
  assert.equal(f.calls.find(call => call.action === 'login_state').args.baseline.formIndex, 0);
});

test('a stale or unknown snapshot id is rejected before polling', async context => {
  const f = fixture();
  const session = await open(f);
  await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  await assert.rejects(f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: 'f'.repeat(36)
  }, { now: f.now() }), error => error.code === 'STALE_REF' && error.status === 409);
  assert.equal(f.calls.some(call => call.action === 'login_state'), false);
});

test('a second login invalidates the first snapshot id', async context => {
  const f = fixture();
  const session = await open(f);
  const first = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  await assert.rejects(f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: first.snapshotId
  }, { now: f.now() }), error => error.code === 'STALE_REF');
});

test('polling waits 250ms between reads and stops on the first success', async context => {
  const f = fixture({
    states: [
      { url: `${origin}/login`, urlChanged: false, passwordPresent: true, formPresent: true, formGone: false, errorSignal: false, challenge: { tier: 0, kinds: [] } },
      { url: `${origin}/home`, urlChanged: true, passwordPresent: false, formPresent: false, formGone: false, errorSignal: false, challenge: { tier: 0, kinds: [] } }
    ]
  });
  const session = await open(f);
  const login = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  const started = f.now();
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId
  }, { now: f.now() });
  const polls = f.calls.filter(call => call.action === 'login_state');
  assert.equal(polls.length, 2);
  assert.equal(polls[1].at - polls[0].at, 250);
  assert.equal(f.now() - started, 250);
  assert.equal(result.result, 'success');
});

test('AC-C6: a URL change with the password still present times out as unconfirmed', async context => {
  const f = fixture({
    states: [{
      url: `${origin}/welcome`, urlChanged: true, passwordPresent: true,
      formPresent: true, formGone: false, errorSignal: false,
      challenge: { tier: 0, kinds: [] }
    }]
  });
  const session = await open(f);
  const login = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId, timeoutMs: 500
  }, { now: f.now() });
  assert.equal(result.result, 'unconfirmed');
  assert.deepEqual(result.signals, ['password_field_present', 'timeout']);
  assert.equal(f.now() - Date.parse('2026-12-11T10:00:00Z'), 500);
});

test('without a login snapshot an already-missing password never counts as success', async context => {
  const f = fixture({
    states: [{
      url: `${origin}/home`, urlChanged: true, passwordPresent: false,
      formPresent: false, formGone: false, errorSignal: false,
      challenge: { tier: 0, kinds: [] }
    }]
  });
  const session = await open(f);
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {
    timeoutMs: 500
  }, { now: f.now() });
  assert.equal(result.result, 'unconfirmed');
  assert.deepEqual(result.signals, ['timeout']);
});

test('without a login snapshot a password seen on the first poll can still succeed', async context => {
  const f = fixture({
    states: [
      { url: `${origin}/login`, urlChanged: false, passwordPresent: true, formPresent: true, formGone: false, errorSignal: false, challenge: { tier: 0, kinds: [] } },
      { url: `${origin}/home`, urlChanged: true, passwordPresent: false, formPresent: false, formGone: false, errorSignal: false, challenge: { tier: 0, kinds: [] } }
    ]
  });
  const session = await open(f);
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {}, { now: f.now() });
  assert.equal(result.result, 'success');
});

test('AC-C5: an error signal on a still-visible password field is failed and not retried', async context => {
  const f = fixture({
    states: [{
      url: `${origin}/login`, urlChanged: false, passwordPresent: true,
      formPresent: true, formGone: false, errorSignal: true,
      challenge: { tier: 0, kinds: [] }
    }]
  });
  const session = await open(f);
  const login = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId
  }, { now: f.now() });
  assert.equal(result.result, 'failed');
  assert.deepEqual(result.signals, ['password_field_present', 'error_text']);
  assert.equal(f.calls.filter(call => call.action === 'login_state').length, 1);
});

test('a challenge wins over a missing password field', async context => {
  const f = fixture({
    states: [{
      url: `${origin}/verify`, urlChanged: true, passwordPresent: false,
      formPresent: false, formGone: true, errorSignal: false,
      challenge: { tier: 2, kinds: ['captcha'] }
    }]
  });
  const session = await open(f);
  const login = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  const result = await f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId
  }, { now: f.now() });
  assert.equal(result.result, 'challenge');
  assert.deepEqual(result.signals, ['challenge']);
  assert.deepEqual(result.challenge, { tier: 2, kinds: ['captcha'] });
});

test('timeout defaults to 8000ms and is capped at 20000ms', async context => {
  const f = fixture({
    states: [{
      url: `${origin}/login`, urlChanged: false, passwordPresent: true,
      formPresent: true, formGone: false, errorSignal: false,
      challenge: { tier: 0, kinds: [] }
    }]
  });
  const session = await open(f);
  const login = await f.workspace.perform({ owner }, session.id, 'login', {}, { now: f.now() });
  const started = f.now();
  await f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId
  }, { now: f.now() });
  assert.equal(f.now() - started, 8000);

  await assert.rejects(f.workspace.perform({ owner }, session.id, 'login_result', {
    snapshotId: login.snapshotId, timeoutMs: 20001
  }, { now: f.now() }), /timeoutMs|<= 20000|less than or equal/);
});
