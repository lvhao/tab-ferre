import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';
import { fail } from '../src/errors.js';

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

const owner = 'a'.repeat(32);

function fixture() {
  const archive = memoryArchive(), calls = [];
  let current = 1000;
  const bridge = {
    ws: {},
    timeoutMs: 20_000,
    async call(session, action, args = {}, options = {}) {
      calls.push({ session, action, args, options, at: current });
      if (action === 'open') return { mode: 'agent', windowId: 1, keepLive: false };
      if (action === 'snapshot') return { nodes: [] };
      if (action === 'get') return { kind: args.kind, value: 'ok' };
      return { ok: true };
    }
  };
  const workspace = createWorkspace({
    archive, bridge,
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '2' }),
    now: () => current
  });
  return {
    archive, bridge, workspace, calls,
    now: () => current,
    advance: value => { current += value; }
  };
}

async function opened() {
  const state = fixture();
  const session = await state.workspace.open(
    owner, { url: 'https://fixture.test/one', new_round: true }, state.now());
  state.calls.length = 0;
  return { ...state, id: session.id };
}

// Wrap the bridge so the fixture still records every call, then fail only `snapshot`.
function failing(state, makeError) {
  const original = state.bridge.call;
  let attempts = 0;
  state.bridge.call = async (session, action, args, options) => {
    const result = await original(session, action, args, options);
    if (action !== 'snapshot') return result;
    const error = makeError(++attempts, state);
    if (error) throw error;
    return result;
  };
}

test('an undispatched failure is retried once inside the same budget and marked retried', async () => {
  const state = await opened();
  failing(state, attempt => {
    if (attempt > 1) return null;
    return Object.assign(fail('Channel closed before send', 409, 'TAB_BUSY'), { dispatched: false });
  });
  const result = await state.workspace.perform({ owner }, state.id, 'snapshot', {});
  assert.equal(result.retried, true);
  assert.equal(state.calls.length, 2);
  // Both attempts share the action's deadline; the retry never gets a fresh timeout.
  assert.equal(state.calls[0].options.deadline, state.calls[1].options.deadline);
  assert.equal(state.calls[0].options.deadline, 21_000);
  assert.deepEqual(state.archive.get(state.id).logs.slice(-2).map(entry => entry.outcome),
    ['retry', 'ok']);
});

test('a retry that fails again reports attempt 2 and keeps the undispatched fact', async () => {
  const state = await opened();
  failing(state, () => Object.assign(fail('Channel closed before send', 409, 'TAB_BUSY'),
    { dispatched: false }));
  await assert.rejects(state.workspace.perform({ owner }, state.id, 'snapshot', {}), error => {
    assert.equal(error.code, 'TAB_BUSY');
    assert.equal(error.attempt, 2);
    assert.equal(error.dispatched, false);
    return true;
  });
  // Exactly one retry, never a third attempt.
  assert.equal(state.calls.length, 2);
});

test('a dispatched failure is never retried and says so', async () => {
  const state = await opened();
  failing(state, () => Object.assign(fail('Page stopped responding', 504, 'OUTCOME_UNKNOWN'),
    { dispatched: true }));
  await assert.rejects(state.workspace.perform({ owner }, state.id, 'snapshot', {}), error => {
    assert.equal(error.dispatched, true);
    assert.equal('attempt' in error, false);
    return true;
  });
  assert.equal(state.calls.length, 1);
});

test('an unknown outcome is never retried: absence of proof is not proof of safety', async () => {
  const state = await opened();
  failing(state, () => fail('Channel timed out; outcome unknown', 504, 'OUTCOME_UNKNOWN'));
  await assert.rejects(state.workspace.perform({ owner }, state.id, 'snapshot', {}), error => {
    assert.equal('dispatched' in error, false);
    assert.equal('attempt' in error, false);
    return true;
  });
  assert.equal(state.calls.length, 1);
});

test('no retry happens when the first attempt consumed the action budget', async () => {
  const state = await opened();
  failing(state, (attempt, current) => {
    current.advance(20_000);
    return attempt === 1
      ? Object.assign(fail('Channel closed before send', 409, 'TAB_BUSY'), { dispatched: false })
      : null;
  });
  await assert.rejects(state.workspace.perform({ owner }, state.id, 'snapshot', {}), error => {
    assert.equal(error.dispatched, false);
    assert.equal('attempt' in error, false);
    return true;
  });
  assert.equal(state.calls.length, 1);
});

test('the retry is sequential: no second command is in flight during the first', async () => {
  const state = await opened();
  const original = state.bridge.call;
  let attempts = 0, inFlight = 0, peak = 0;
  state.bridge.call = async (session, action, args, options) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      const result = await original(session, action, args, options);
      if (action === 'snapshot' && ++attempts === 1)
        throw Object.assign(fail('Channel closed before send', 409, 'TAB_BUSY'), { dispatched: false });
      return result;
    } finally { inFlight -= 1; }
  };
  const result = await state.workspace.perform({ owner }, state.id, 'snapshot', {});
  assert.equal(result.retried, true);
  assert.equal(peak, 1);
  assert.equal(state.calls.length, 2);
});

test('an undispatched open is retried once without creating a second record', async () => {
  const state = fixture();
  const original = state.bridge.call;
  let attempts = 0;
  state.bridge.call = async (session, action, args, options) => {
    if (action === 'open' && ++attempts === 1)
      throw Object.assign(fail('Channel closed before send', 503, 'EXTENSION_OFFLINE'), { dispatched: false });
    return original(session, action, args, options);
  };
  const session = await state.workspace.open(
    owner, { url: 'https://fixture.test/one', new_round: true }, state.now());
  assert.equal(attempts, 2);
  assert.equal(state.archive.all().length, 1);
  assert.equal(session.mode, 'agent');
  assert.equal(session.retried, true);
  assert.deepEqual(state.archive.get(session.id).logs.map(entry => entry.outcome), ['retry', 'ok']);
  // The retry fact is per result; the stored session and a later inspect must not claim it.
  assert.equal(Object.hasOwn(state.archive.get(session.id), 'retried'), false);
  assert.equal(state.workspace.inspect({ owner }, session.id).retried, undefined);
});

test('an open that does not retry carries no retried flag', async () => {
  const state = await opened();
  const result = await state.workspace.open(
    owner, { url: 'https://fixture.test/two', new_round: true }, state.now());
  assert.equal(result.retried, undefined);
});
