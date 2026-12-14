import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAction, keepLiveModes } from '../src/actions.js';
import { createWorkspace } from '../src/workspace.js';
import { createWorkflow, normalizeWorkflow } from '../src/workflow.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const owner = 'a'.repeat(32);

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

function permissiveSafety() {
  return {
    maxTabs: 10,
    status: () => ({ ok: true }),
    guardBatch: () => ({ profile: 'test', maxTabs: 10, maxDetailTabs: 10, navigationsPerMinute: 120 }),
    guardNavigation: async () => ({ profile: 'test', waitedMs: 0 }),
    refundNavigation: () => ({ navigationsLastMinute: 0 }),
    assertNotStopped() {},
    assertHumanized() {},
    challenge: () => ({ stopped: true }),
    resume() {},
    selectProfile() {},
    stop() {},
    stopped: () => false
  };
}

function fakeBridge({ legacy = false, onKeepLive } = {}) {
  const calls = [];
  let next = 0;
  return {
    ws: {}, calls,
    async call(session, action, args = {}) {
      calls.push({ session, action, args });
      if (action === 'open') {
        const mode = args.keepLiveMode ?? (args.keepLive ? 'live' : 'throttled');
        return legacy
          ? { mode: 'agent', windowId: 1, keepLive: mode === 'live' }
          : { mode: 'agent', windowId: 1, keepLive: mode === 'live', keepLiveMode: mode };
      }
      if (action === 'keep_live') {
        if (onKeepLive) await onKeepLive(args);
        const mode = args.mode;
        return legacy ? { keepLive: mode === 'live' } : { keepLive: mode === 'live', keepLiveMode: mode };
      }
      if (action === 'click') {
        if (args.new_tab) return { ok: true, newTabUrl: 'https://fixture.test/child', referrer: 'https://fixture.test/' };
        return { ok: true };
      }
      if (action === 'close') return { mode: 'closed' };
      if (action === 'snapshot') return { nodes: [] };
      return { ok: true };
    }
  };
}

function fixture(bridgeOptions = {}) {
  const archive = memoryArchive(), bridge = fakeBridge(bridgeOptions);
  let current = 1000;
  const workspace = createWorkspace({
    archive, bridge, safety: permissiveSafety(),
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10' }),
    now: () => current,
    sleep: async () => {}
  });
  return { archive, bridge, workspace, now: () => current };
}

test('AC-2 validateAction enforces keep_live mode/enabled exclusivity and enum', () => {
  assert.deepEqual(validateAction('keep_live', { mode: 'live' }), { mode: 'live' });
  assert.deepEqual(validateAction('keep_live', { mode: 'throttled' }), { mode: 'throttled' });
  assert.deepEqual(validateAction('keep_live', { mode: 'frozen' }), { mode: 'frozen' });
  assert.deepEqual(validateAction('keep_live', { enabled: true }), { enabled: true });
  assert.deepEqual(validateAction('keep_live', { enabled: false }), { enabled: false });
  assert.throws(() => validateAction('keep_live', {}), /keep_live requires mode or enabled/);
  assert.throws(() => validateAction('keep_live', { mode: 'live', enabled: true }),
    /keep_live accepts mode or enabled, not both/);
  assert.throws(() => validateAction('keep_live', { mode: 'off' }), /Invalid mode/);
  assert.throws(() => validateAction('keep_live', { enabled: 'yes' }), /Invalid enabled/);
  assert.throws(() => validateAction('keep_live', { mode: 'live', extra: 1 }), /Unexpected arguments/);
  assert.deepEqual(keepLiveModes, ['live', 'throttled', 'frozen']);
});

test('AC-2 workspace open defaults to throttled and keep_live sends mode and updates inspect', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/default', name: '默认档' }, now());
  const openCall = bridge.calls.find(call => call.action === 'open');
  assert.equal(openCall.args.keepLiveMode, 'throttled');
  const initial = workspace.inspect({ owner }, opened.id);
  assert.equal(initial.keepLiveMode, 'throttled');
  assert.equal(initial.keepLive, false);

  const frozen = await workspace.perform({ owner }, opened.id, 'keep_live', { mode: 'frozen' });
  assert.deepEqual(frozen, { keepLive: false, keepLiveMode: 'frozen' });
  assert.equal(bridge.calls.at(-1).args.mode, 'frozen');
  let inspected = workspace.inspect({ owner }, opened.id);
  assert.equal(inspected.keepLiveMode, 'frozen');
  assert.equal(inspected.keepLive, false);

  const live = await workspace.perform({ owner }, opened.id, 'keep_live', { enabled: true });
  assert.deepEqual(live, { keepLive: true, keepLiveMode: 'live' });
  assert.equal(bridge.calls.at(-1).args.mode, 'live');
  inspected = workspace.inspect({ owner }, opened.id);
  assert.equal(inspected.keepLiveMode, 'live');
  assert.equal(inspected.keepLive, true);

  const off = await workspace.perform({ owner }, opened.id, 'keep_live', { enabled: false });
  assert.deepEqual(off, { keepLive: false, keepLiveMode: 'throttled' });
  assert.equal(bridge.calls.at(-1).args.mode, 'throttled');
});

test('AC-2 workspace keep_live rejects missing, conflicting and invalid values without a bridge call', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/invalid', name: '非法档' }, now());
  const before = bridge.calls.length;
  for (const args of [{}, { mode: 'live', enabled: true }, { mode: 'off' }, { enabled: 'yes' }]) {
    await assert.rejects(workspace.perform({ owner }, opened.id, 'keep_live', args), error => {
      assert.equal(error.code, 'INVALID_REQUEST');
      return true;
    });
  }
  assert.equal(bridge.calls.length, before);
});

test('AC-2 legacy bridge responses normalize keepLive without keepLiveMode', async () => {
  const { workspace, bridge, now } = fixture({ legacy: true });
  const opened = await workspace.open(owner, { url: 'https://fixture.test/legacy', name: '旧扩展' }, now());
  assert.equal(workspace.inspect({ owner }, opened.id).keepLiveMode, 'throttled');
  assert.equal(workspace.inspect({ owner }, opened.id).keepLive, false);
  const live = await workspace.perform({ owner }, opened.id, 'keep_live', { enabled: true });
  assert.deepEqual(live, { keepLive: true, keepLiveMode: 'live' });
  assert.equal(workspace.inspect({ owner }, opened.id).keepLiveMode, 'live');
  const frozen = await workspace.perform({ owner }, opened.id, 'keep_live', { mode: 'frozen' });
  assert.deepEqual(frozen, { keepLive: false, keepLiveMode: 'throttled' });
  assert.equal(bridge.calls.at(-1).args.mode, 'frozen');
  assert.equal(workspace.inspect({ owner }, opened.id).keepLiveMode, 'throttled');
});

test('AC-8 workspace open maps keepLive/keepLiveMode, rejects conflicts and inherits full mode on new_tab', async () => {
  const { workspace, bridge, now } = fixture();
  const live = await workspace.open(owner, { url: 'https://fixture.test/a', name: '映射', keepLive: true }, now());
  assert.equal(workspace.inspect({ owner }, live.id).keepLiveMode, 'live');
  assert.equal(workspace.inspect({ owner }, live.id).keepLive, true);
  assert.equal(bridge.calls.at(-1).args.keepLiveMode, 'live');

  const off = await workspace.open(owner, { url: 'https://fixture.test/b', keepLive: false }, now());
  assert.equal(workspace.inspect({ owner }, off.id).keepLiveMode, 'throttled');
  assert.equal(bridge.calls.at(-1).args.keepLiveMode, 'throttled');

  const frozen = await workspace.open(owner, { url: 'https://fixture.test/c', keepLiveMode: 'frozen' }, now());
  assert.equal(workspace.inspect({ owner }, frozen.id).keepLiveMode, 'frozen');
  assert.equal(workspace.inspect({ owner }, frozen.id).keepLive, false);
  assert.equal(bridge.calls.at(-1).args.keepLiveMode, 'frozen');

  const before = bridge.calls.length;
  await assert.rejects(workspace.open(owner, { url: 'https://fixture.test/d', keepLive: true, keepLiveMode: 'frozen' }, now()),
    /open accepts keepLive or keepLiveMode, not both/);
  await assert.rejects(workspace.open(owner, { url: 'https://fixture.test/d', keepLiveMode: 'off' }, now()),
    /Invalid keepLiveMode/);
  assert.equal(bridge.calls.length, before);

  const clicked = await workspace.perform({ owner }, frozen.id, 'click', { ref: 'e1', new_tab: true });
  const childOpen = bridge.calls.filter(call => call.action === 'open').at(-1);
  assert.equal(childOpen.args.keepLiveMode, 'frozen');
  assert.equal(workspace.inspect({ owner }, clicked.newTab.id).keepLiveMode, 'frozen');
});

test('AC-8 open_many passes one mode to every open and rejects conflicts before opening', async () => {
  const { workspace, bridge, now } = fixture();
  const frozen = await workspace.openMany(owner, {
    urls: ['https://fixture.test/1', 'https://fixture.test/2'], keepLiveMode: 'frozen', name: '批量冻结'
  }, now());
  assert.equal(frozen.ok, true);
  const opens = bridge.calls.filter(call => call.action === 'open');
  assert.equal(opens.length, 2);
  assert.ok(opens.every(call => call.args.keepLiveMode === 'frozen'));
  assert.ok(frozen.sessions.every(item => {
    const inspected = workspace.inspect({ owner }, item.id);
    return inspected.keepLiveMode === 'frozen' && inspected.keepLive === false;
  }));

  const live = await workspace.openMany(owner, {
    urls: ['https://fixture.test/3'], keepLive: true, name: '批量live'
  }, now());
  assert.equal(live.ok, true);
  assert.equal(bridge.calls.at(-1).args.keepLiveMode, 'live');
  assert.equal(workspace.inspect({ owner }, live.sessions[0].id).keepLiveMode, 'live');

  const defaults = await workspace.openMany(owner, {
    urls: ['https://fixture.test/4'], name: '批量默认'
  }, now());
  assert.equal(bridge.calls.at(-1).args.keepLiveMode, 'throttled');
  assert.equal(workspace.inspect({ owner }, defaults.sessions[0].id).keepLiveMode, 'throttled');

  const count = bridge.calls.length;
  await assert.rejects(workspace.openMany(owner, {
    urls: ['https://fixture.test/5'], keepLive: true, keepLiveMode: 'live'
  }, now()), /open_many accepts keepLive or keepLiveMode, not both/);
  await assert.rejects(workspace.openMany(owner, {
    urls: ['https://fixture.test/5'], keepLiveMode: 'off'
  }, now()), /Invalid keepLiveMode/);
  assert.equal(bridge.calls.length, count);
});

test('AC-8 workflow open/open_batch accept keepLiveMode and reject conflicts or invalid modes', async context => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-keep-live-workflow-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const archive = memoryArchive(), bridge = fakeBridge();
  let current = 1000;
  const safety = permissiveSafety();
  const workspace = createWorkspace({
    archive, bridge, safety, now: () => current, sleep: async () => {},
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10' })
  });
  const workflow = createWorkflow({ workspace, safety, stateDir, now: () => current, ownerForRun: () => owner });
  const base = { name: 'workflow-live', budgetMs: 120000, safety: { profile: 'fast', allowFast: true } };
  const settle = async runId => {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const state = workflow.status(runId);
      if (state.state !== 'running' && state.state !== 'cancelling') return state;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('workflow did not settle');
  };

  for (const step of [
    { type: 'open', url: 'https://fixture.test/w1', keepLive: true, keepLiveMode: 'live' },
    { type: 'open_batch', urls: ['https://fixture.test/w2'], keepLive: false, keepLiveMode: 'frozen' },
    { type: 'open', url: 'https://fixture.test/w3', keepLiveMode: 'off' },
    { type: 'open_batch', urls: ['https://fixture.test/w4'], keepLiveMode: 'off' }
  ]) {
    assert.throws(() => normalizeWorkflow({ ...base, steps: [step] }), error => {
      assert.equal(error.code, 'INVALID_REQUEST');
      return true;
    });
  }

  const opened = await workflow.run({ ...base, async: true, steps: [
    { type: 'open', url: 'https://fixture.test/w5', keepLiveMode: 'frozen', as: 'frozen' },
    { type: 'open_batch', urls: ['https://fixture.test/w6'], keepLiveMode: 'throttled' }
  ] });
  assert.equal(opened.state, 'running');
  const settled = await settle(opened.runId);
  assert.equal(settled.state, 'done');
  assert.equal(settled.ok, true, JSON.stringify(settled.errors));
  const openCalls = bridge.calls.filter(call => call.action === 'open');
  assert.deepEqual(openCalls.map(call => call.args.keepLiveMode), ['frozen', 'throttled']);
});
