import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.js';
import { createSafety } from '../src/safety.js';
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
    prune() {}
  };
}
function fakeBridge() {
  const calls = [], failures = new Map(), nextFailures = new Map(), holds = new Map();
  return {
    ws: {},
    calls,
    fail(session, action, error) { failures.set(`${session}\0${action}`, error); },
    failNext(action, error) { nextFailures.set(action, error); },
    hold(session, action) {
      const key = `${session}\0${action}`;
      let release, started;
      const startedPromise = new Promise(resolve => { started = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      holds.set(key, { gate, started });
      return { started: startedPromise, release };
    },
    async call(session, action, args = {}) {
      calls.push({ session, action, args });
      const key = `${session}\0${action}`;
      if (failures.has(key)) {
        const error = failures.get(key);
        failures.delete(key);
        throw error;
      }
      if (nextFailures.has(action)) {
        const error = nextFailures.get(action);
        nextFailures.delete(action);
        throw error;
      }
      const hold = holds.get(key);
      if (hold) {
        holds.delete(key);
        hold.started();
        await hold.gate;
      }
      if (action === 'open') { const mode = args.keepLiveMode ?? (args.keepLive ? 'live' : 'throttled'); return { mode: 'agent', windowId: 1, keepLive: mode === 'live', keepLiveMode: mode }; }
      if (action === 'close') return { mode: 'closed' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'keep_live') { const mode = args.mode ?? (args.enabled ? 'live' : 'off'); return { keepLive: mode === 'live', keepLiveMode: mode }; }
      if (action === 'click' && args.new_tab)
        return { newTabUrl: 'https://fixture.test/child', referrer: 'https://fixture.test/' };
      if (action === 'snapshot') return { nodes: [] };
      return { ok: true };
    }
  };
}
const challengeError = () => Object.assign(
  new Error('Challenge page detected; the tab has been handed off to the human'),
  { code: 'CHALLENGE', status: 409, details: { tier: 3, kinds: ['account_locked'] } }
);
function fixture(context, env = {}) {
  const archive = memoryArchive(), bridge = fakeBridge();
  let current = 1_000_000;
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-workspace-safety-'));
  const safety = createSafety({ now: () => current });
  const workspace = createWorkspace({
    archive, bridge, safety,
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '3', ...env }),
    now: () => current
  });
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return {
    archive, bridge, workspace, safety, stateDir,
    now: () => current,
    advance: milliseconds => { current += milliseconds; }
  };
}
const owner = 'a'.repeat(32);

test('a CHALLENGE stops the workflow, hands off, closes siblings and persists nothing', async context => {
  const { workspace, bridge, safety, stateDir, now } = fixture(context);
  const challenged = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());
  const sibling = await workspace.open(owner, { url: 'https://www.xiaohongshu.com/explore/2' }, now());
  bridge.fail(challenged.id, 'snapshot', Object.assign(
    new Error('Challenge page detected; the tab has been handed off to the human'),
    { code: 'CHALLENGE', status: 409, details: { tier: 3, kinds: ['account_locked'] } }
  ));

  let failure;
  await assert.rejects(workspace.perform({ owner }, challenged.id, 'snapshot', {}), error => {
    failure = error;
    return error.code === 'CHALLENGE';
  });
  assert.equal(failure.partial, true);
  assert.equal(failure.stopped, true);
  assert.equal(failure.details.reason, 'challenge');
  assert.equal(failure.details.stopped, true);
  assert.match(failure.message, /safety stop-all active/);

  assert.equal((await workspace.inspect({ owner }, challenged.id)).mode, 'human');
  assert.equal((await workspace.inspect({ owner }, sibling.id)).mode, 'closed');
  assert.ok(bridge.calls.some(call => call.session === challenged.id && call.action === 'handoff'));
  assert.ok(bridge.calls.some(call => call.session === sibling.id && call.action === 'close'));

  // Stop-all blocks automation for this owner on every origin, and the challenge writes no
  // cooldown file: the next request starts clean once the round ends.
  await assert.rejects(workspace.perform({ owner }, challenged.id, 'snapshot', {}),
    error => error.code === 'STOPPED');
  await assert.rejects(workspace.perform({ owner }, challenged.id, 'reload', {}),
    error => error.code === 'STOPPED');
  await assert.rejects(workspace.open(owner, { url: 'https://example.org', name: '新任务', new_round: true }, now()),
    error => error.code === 'STOPPED');
  await assert.rejects(workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '再试', new_round: true
  }, now()), error => error.code === 'STOPPED');
  assert.equal(existsSync(join(stateDir, 'safety.json')), false);

  // round-end lifts the stop; no cooldown outlives it.
  assert.deepEqual(await workspace.endRound(owner), { closed: 0, kept: 1, failed: 0 });
  assert.equal(safety.status(owner).stopped, false);
  const recovered = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '恢复', new_round: true
  }, now());
  assert.equal(recovered.round, '恢复');
});

test('humanize:false never reaches a high-risk page', async context => {
  const { workspace, bridge, now } = fixture(context);
  const risky = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '小红书', new_round: true
  }, now());
  const clicks = bridge.calls.filter(call => call.action === 'click').length;
  await assert.rejects(workspace.perform({ owner }, risky.id, 'click', { ref: 'r1', humanize: false }),
    error => error.code === 'INVALID_REQUEST' && /humanize:false/.test(error.message));
  assert.equal(bridge.calls.filter(call => call.action === 'click').length, clicks);

  const ordinary = await workspace.open(owner, { url: 'https://example.org', name: '普通', new_round: true }, now());
  await workspace.perform({ owner }, ordinary.id, 'click', { ref: 'r1', humanize: false });
  assert.ok(bridge.calls.some(call => call.session === ordinary.id && call.action === 'click'));
});

test('open, new-tab clicks and navigate all consume the pacing bucket', async context => {
  const { workspace, advance, now } = fixture(context);
  const tab = await workspace.open(owner, { url: 'https://fixture.test', name: '节奏', new_round: true }, now());
  await workspace.perform({ owner }, tab.id, 'navigate', { url: 'https://fixture.test/second' });
  await workspace.perform({ owner }, tab.id, 'click', { ref: 'r1', new_tab: true });
  await workspace.perform({ owner }, tab.id, 'reload', {});
  await assert.rejects(
    workspace.perform({ owner }, tab.id, 'navigate', { url: 'https://fixture.test/fourth' }),
    error => error.code === 'RATE_LIMITED'
  );
  advance(10_000);
  await workspace.perform({ owner }, tab.id, 'navigate', { url: 'https://fixture.test/fifth' });
});

test('the ten-tab hard cap wins over a raised round quota', async context => {
  const { workspace, safety, now } = fixture(context, { TAB_FERRE_MAX_TABS_PER_ROUND: '20' });
  safety.selectProfile(owner, { profile: 'fast', allowFast: true });
  for (let index = 0; index < 10; index++)
    await workspace.open(owner, {
      url: `https://example.org/${index}`, name: '批量', ...(index === 0 ? { new_round: true } : {})
    }, now());
  await assert.rejects(
    workspace.open(owner, { url: 'https://example.org/ten', name: '批量' }, now()),
    error => error.code === 'QUOTA_EXCEEDED' && /at most 10/.test(error.message)
  );
});

test('a direct stop-all blocks automation, allows cleanup and resumes with the round', async context => {
  const { workspace, safety, now } = fixture(context);
  const tab = await workspace.open(owner, { url: 'https://example.org', name: '停止', new_round: true }, now());
  safety.stop(owner, { reason: 'workflow-budget' });
  await assert.rejects(workspace.perform({ owner }, tab.id, 'snapshot', {}), error => error.code === 'STOPPED');
  await assert.rejects(workspace.open(owner, { url: 'https://example.org/two', name: '停止' }, now()),
    error => error.code === 'STOPPED');
  assert.deepEqual(await workspace.perform({ owner }, tab.id, 'close', {}), { mode: 'closed' });
  assert.equal(safety.stopped(owner), true);
  assert.deepEqual(await workspace.endRound(owner), { closed: 0, kept: 0, failed: 0 });
  assert.equal(safety.stopped(owner), false);
  const reopened = await workspace.open(owner, { url: 'https://example.org/three', name: '恢复', new_round: true }, now());
  assert.equal(reopened.round, '恢复');
});

test('other owners are not stopped by one workflow challenge', async context => {
  const { workspace, bridge, now } = fixture(context);
  const tab = await workspace.open(owner, { url: 'https://example.org', name: '甲', new_round: true }, now());
  bridge.fail(tab.id, 'snapshot', Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }));
  await assert.rejects(workspace.perform({ owner }, tab.id, 'snapshot', {}), error => error.code === 'CHALLENGE');
  const other = 'b'.repeat(32);
  const opened = await workspace.open(other, { url: 'https://example.org/other', name: '乙', new_round: true }, now());
  assert.equal(opened.round, '乙');
  // Observation still works for the other owner.
  assert.ok(await workspace.perform({ owner: other }, opened.id, 'snapshot', {}));
});

test('a challenge stops only the challenged owner, even on the same host', async context => {
  const { workspace, bridge, now } = fixture(context);
  const other = 'b'.repeat(32);
  const otherTab = await workspace.open(other, {
    url: 'https://www.xiaohongshu.com/explore', name: '乙', new_round: true
  }, now());
  const tab = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '甲', new_round: true
  }, now());
  bridge.fail(tab.id, 'snapshot', Object.assign(
    new Error('Challenge page detected; the tab has been handed off to the human'),
    { code: 'CHALLENGE', status: 409, details: { tier: 3, kinds: ['account_locked'] } }
  ));
  await assert.rejects(workspace.perform({ owner }, tab.id, 'snapshot', {}), error => error.code === 'CHALLENGE');

  // The stop is per owner: another connection keeps working on the same host.
  assert.ok(await workspace.perform({ owner: other }, otherTab.id, 'snapshot', {}));
  await workspace.perform({ owner: other }, otherTab.id, 'navigate', { url: 'https://www.xiaohongshu.com/other' });
  await workspace.perform({ owner: other }, otherTab.id, 'reload', {});
});

test('a sibling that is busy during a challenge is closed once its action ends', async context => {
  const { workspace, bridge, now } = fixture(context);
  const challenged = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '甲', new_round: true
  }, now());
  const sibling = await workspace.open(owner, { url: 'https://www.xiaohongshu.com/explore/2' }, now());
  const hold = bridge.hold(sibling.id, 'snapshot');
  const pending = workspace.perform({ owner }, sibling.id, 'snapshot', {});
  await hold.started;
  bridge.fail(challenged.id, 'snapshot', challengeError());
  await assert.rejects(workspace.perform({ owner }, challenged.id, 'snapshot', {}),
    error => error.code === 'CHALLENGE');

  // The busy tab cannot be closed mid-action, but it is queued instead of leaked.
  assert.equal((await workspace.inspect({ owner }, sibling.id)).mode, 'agent');
  hold.release();
  await pending;
  await workspace.sweep();
  assert.equal((await workspace.inspect({ owner }, sibling.id)).mode, 'closed');
  assert.ok(bridge.calls.some(call => call.session === sibling.id && call.action === 'close'));
});

test('a CHALLENGE during open hands the opening tab off', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  bridge.failNext('open', challengeError());
  let failure;
  await assert.rejects(
    workspace.open(owner, { url: 'https://www.xiaohongshu.com/explore', name: '甲', new_round: true }, now()),
    error => { failure = error; return error.code === 'CHALLENGE'; }
  );
  const opened = bridge.calls.find(call => call.action === 'open');
  assert.ok(opened);
  assert.ok(bridge.calls.some(call => call.session === opened.session && call.action === 'handoff'));
  assert.equal((await workspace.inspect({ owner }, opened.session)).mode, 'human');
  assert.equal(failure.partial, true);
  assert.equal(failure.details.reason, 'challenge');
  assert.equal(safety.stopped(owner), true);
});

test('a CHALLENGE during navigate hands the tab off like other actions', async context => {
  const { workspace, bridge, now } = fixture(context);
  const tab = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '甲', new_round: true
  }, now());
  bridge.fail(tab.id, 'navigate', challengeError());
  await assert.rejects(
    workspace.perform({ owner }, tab.id, 'navigate', { url: 'https://www.xiaohongshu.com/next' }),
    error => error.code === 'CHALLENGE'
  );
  assert.ok(bridge.calls.some(call => call.session === tab.id && call.action === 'handoff'));
  assert.equal((await workspace.inspect({ owner }, tab.id)).mode, 'human');
});

test('ending the round lifts a stop written directly by a challenge', async context => {
  const { workspace, safety, now } = fixture(context);
  const tab = await workspace.open(owner, { url: 'https://example.org', name: '停止', new_round: true }, now());
  safety.challenge({ owner, session: tab.id, origin: 'https://example.org' });
  assert.equal(safety.stopped(owner), true);
  await assert.rejects(workspace.perform({ owner }, tab.id, 'snapshot', {}),
    error => error.code === 'STOPPED');
  await workspace.endRound(owner);
  assert.equal(safety.stopped(owner), false);
});
