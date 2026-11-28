import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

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
    frame(session) { session.frames.push({ seq: session.frames.length + 1, at: 1, bytes: 3 }); this.save(session); },
    readFrame() { return Buffer.from('frame'); },
    prune() {}
  };
}
function fakeBridge() {
  const calls = [];
  return {
    ws: {},
    calls,
    async call(session, action, args = {}) {
      calls.push({ session, action, args });
      if (action === 'open') return { mode: 'agent', windowId: 1, keepLive: Boolean(args.keepLive) };
      if (action === 'close') return { mode: 'closed' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      if (action === 'take' || action === 'handoff') return { mode: 'human' };
      if (action === 'resume') return { mode: 'agent' };
      if (action === 'keep_live') return { enabled: Boolean(args.enabled) };
      if (action === 'click' && args.new_tab)
        return { newTabUrl: 'https://fixture.test/child', referrer: 'https://fixture.test/' };
      if (action === 'observe') return args.ax === false ? { data: '/9j/' } : { ax: { nodes: [] }, data: '/9j/' };
      if (action === 'snapshot') return { nodes: [] };
      return { ok: true };
    }
  };
}
function fixture(env = {}) {
  const archive = memoryArchive(), bridge = fakeBridge();
  let current = 1000;
  const workspace = createWorkspace({
    archive, bridge, policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '2', ...env }),
    now: () => current
  });
  return { archive, bridge, workspace, at: value => { current = value; }, advance: value => { current += value; }, now: () => current };
}
const owner = 'a'.repeat(32);

test('opens join one round and the round quota is enforced', async () => {
  const { workspace, archive, now } = fixture();
  const first = await workspace.open(owner, { url: 'https://fixture.test/one', name: '研究', new_round: true }, now());
  const second = await workspace.open(owner, { url: 'https://fixture.test/two' }, now());
  assert.equal(first.round, '研究');
  assert.equal(second.roundId, first.roundId);
  assert.equal(archive.all().length, 2);
  await assert.rejects(workspace.open(owner, { url: 'https://fixture.test/three' }, now()), error => {
    assert.equal(error.code, 'QUOTA_EXCEEDED');
    return true;
  });
});

test('new_round supersedes the previous round and ungroups a human-held tab', async () => {
  const { workspace, bridge, now, advance } = fixture();
  const first = await workspace.open(owner, { url: 'https://fixture.test/one', name: '第一轮', new_round: true }, now());
  const taken = await workspace.perform({ viewer: true, owner }, first.id, 'take', {});
  assert.equal(taken.mode, 'human');
  advance(1);
  const second = await workspace.open(owner, { url: 'https://fixture.test/two', name: '第二轮', new_round: true }, now());
  assert.notEqual(second.roundId, first.roundId);
  assert.equal((await workspace.inspect({ viewer: true, owner }, first.id)).roundEnded, true);
  assert.equal((await workspace.inspect({ viewer: true, owner }, first.id)).mode, 'human');
  assert.ok(bridge.calls.some(call => call.session === first.id && call.action === 'ungroup'));
});

test('release closes agent tabs and leaves human tabs under user control', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  assert.deepEqual(await workspace.release(owner), { closed: 1, failed: 0 });
  assert.equal((await workspace.inspect({ viewer: true, owner }, opened.id)).mode, 'closed');
});

test('a child tab inherits its round and keep-live from the opener', async () => {
  const { workspace, bridge, now } = fixture();
  const parent = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  await workspace.perform({ viewer: false, owner }, parent.id, 'keep_live', { enabled: true });
  const clicked = await workspace.perform({ viewer: false, owner }, parent.id, 'click', { ref: 'ref', new_tab: true });
  assert.equal(clicked.newTab.roundId, parent.roundId);
  assert.equal(clicked.newTab.frameCount, 0);
  const child = await workspace.inspect({ viewer: false, owner }, clicked.newTab.id);
  assert.equal(child.keepLive, true);
  const opened = bridge.calls.find(call => call.session === clicked.newTab.id && call.action === 'open');
  assert.equal(opened.args.keepLive, true);
  assert.equal(opened.args.referrer, 'https://fixture.test/');
});

test('sweep expires a lease and can idle a round without touching another owner', async () => {
  const { workspace, now, advance } = fixture({
    TAB_FERRE_LEASE_MS: '1000', TAB_FERRE_ROUND_IDLE_MS: '5000', TAB_FERRE_SESSION_IDLE_MS: '5000'
  });
  workspace.heartbeat(owner);
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  advance(1001);
  await workspace.sweep();
  const info = await workspace.inspect({ viewer: true, owner }, opened.id);
  assert.equal(info.mode, 'closed');
  assert.deepEqual(info.logs.at(-1).outcome, 'lease-expired');
});

test('an idle leased round closes itself while an unleased CLI round stays', async () => {
  const { workspace, now, advance } = fixture({
    TAB_FERRE_LEASE_MS: '10000', TAB_FERRE_ROUND_IDLE_MS: '1000', TAB_FERRE_SESSION_IDLE_MS: '10000'
  });
  workspace.heartbeat(owner);
  const leased = await workspace.open(owner, { url: 'https://fixture.test/leased', name: '租约轮次', new_round: true }, now());
  const cliOwner = 'b'.repeat(32);
  const cli = await workspace.open(cliOwner, { url: 'https://fixture.test/cli', name: 'CLI 轮次', new_round: true }, now());
  advance(1001);
  await workspace.sweep();
  assert.equal((await workspace.inspect({ viewer: true, owner }, leased.id)).mode, 'closed');
  assert.equal((await workspace.inspect({ viewer: true, owner }, leased.id)).logs.at(-1).outcome, 'round-idle');
  assert.equal((await workspace.inspect({ viewer: true, owner }, cli.id)).mode, 'agent');
});

test('inspect can return only the requested sections', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  await workspace.perform({ viewer: false, owner }, opened.id, 'snapshot', {});
  const logsOnly = workspace.inspect({ viewer: true, owner }, opened.id, { sections: ['logs'] });
  assert.ok(Array.isArray(logsOnly.logs));
  for (const name of ['ax', 'frames', 'console', 'errors']) assert.equal(name in logsOnly, false);
  const full = workspace.inspect({ viewer: true, owner }, opened.id);
  assert.ok(full.ax);
  assert.ok(Array.isArray(full.frames));
});

test('recording frames never take a background AX snapshot', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  await workspace.record();
  const observe = bridge.calls.filter(call => call.action === 'observe').at(-1);
  assert.equal(observe.args.ax, false);
  assert.equal(workspace.inspect({ viewer: true, owner }, opened.id).ax, null);
  await workspace.perform({ viewer: false, owner }, opened.id, 'snapshot', {});
  assert.ok(workspace.inspect({ viewer: true, owner }, opened.id).ax);
});

test('inventory reconciliation closes sessions the extension no longer holds', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  workspace.bridgeEvent({ type: 'inventory', sessions: [] });
  const info = await workspace.inspect({ viewer: true, owner }, opened.id);
  assert.equal(info.mode, 'closed');
  assert.equal(info.closedReason, 'external');
});

test('viewer and owner roles stay on their side of the control seam', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  await assert.rejects(workspace.perform({ viewer: true, owner }, opened.id, 'click', { ref: 'ref' }),
    error => error.code === 'FORBIDDEN');
  await assert.rejects(workspace.perform({ viewer: false, owner }, opened.id, 'take', {}),
    error => error.code === 'FORBIDDEN');
  assert.throws(() => workspace.inspect({ viewer: false, owner: 'c'.repeat(32) }, opened.id),
    error => error.code === 'UNKNOWN_SESSION');
  assert.equal((await workspace.inspect({ viewer: true, owner }, opened.id)).mode, 'agent');
});
