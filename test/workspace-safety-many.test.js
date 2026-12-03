import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.js';
import { createSafety, hardMaxNavigationsPerMinute } from '../src/safety.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

// C4 safety integration with the PR #8 batch primitives: open_many is paced and gated as a
// batch, read_many only checks stop/cooldown (count 0), close_many is never gated, and the
// host-wide 120/minute window still binds parallel batches.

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

function fakeBridge(clock) {
  const calls = [];
  const turn = () => new Promise(resolve => setImmediate(resolve));
  return {
    ws: {},
    calls,
    async call(session, action, args = {}) {
      calls.push({ session, action, args, at: clock() });
      if (action === 'open') {
        await turn();
        return { mode: 'agent', windowId: 1, keepLive: Boolean(args.keepLive) };
      }
      if (action === 'read') {
        await turn();
        return {
          title: `title-${session.slice(0, 8)}`,
          url: `https://fixture.test/page/${session.slice(0, 8)}`,
          text: 'body text',
          readyState: 'complete',
          truncated: false
        };
      }
      if (action === 'close') return { mode: 'closed' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'keep_live') return { keepLive: Boolean(args.enabled) };
      if (action === 'snapshot') return { nodes: [] };
      return { ok: true };
    }
  };
}

const owner = 'a'.repeat(32);
const other = 'b'.repeat(32);

function fixture(context, env = {}) {
  const archive = memoryArchive();
  let current = 1_000_000;
  const bridge = fakeBridge(() => current);
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-safety-many-'));
  // Pacing waits advance the virtual clock instead of real time, so a test can observe the
  // wait (and the refill it buys) without sleeping.
  const safety = createSafety({
    stateDir, now: () => current,
    sleep: async milliseconds => { current += milliseconds; }
  });
  const workspace = createWorkspace({
    archive, bridge, safety, now: () => current,
    sleep: async () => {},
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10', ...env })
  });
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return {
    archive, bridge, workspace, safety, stateDir,
    now: () => current,
    advance: milliseconds => { current += milliseconds; }
  };
}

const batchUrls = (prefix, count) =>
  Array.from({ length: count }, (_, index) => `https://fixture.test/${prefix}/${index}`);

test('open_many waits for pacing tokens instead of failing the batch', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  // Drain the safe bucket to one token with three single opens, then close them so the batch
  // is limited by pacing rather than by the round tab quota.
  const seeds = [];
  for (let index = 0; index < 3; index++)
    seeds.push(await workspace.open(owner, {
      url: `https://fixture.test/seed/${index}`, name: '节奏', ...(index === 0 ? { new_round: true } : {})
    }, now()));
  for (const seed of seeds) await workspace.perform({ owner }, seed.id, 'close', {});
  assert.equal(safety.status(owner).navigationsLastMinute, 3);

  const began = now();
  const batch = await workspace.openMany(owner, {
    urls: batchUrls('paced', 2), batchPauseMs: 0
  }, now());
  // One token was left, so the second open waits one refill interval (6/minute = 10s) and then
  // opens; the batch does not fail on the first missing token.
  assert.equal(batch.ok, true);
  assert.equal(batch.opened, 2);
  assert.equal(batch.skipped, 0);
  assert.ok(now() - began >= 10_000);
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 5);
  assert.equal(safety.status(owner).navigationsLastMinute, 5);
});

test('open_many holds the safe profile total, counting the feed tab', async context => {
  const { workspace, archive, now } = fixture(context);
  await workspace.open(owner, { url: 'https://fixture.test/feed', name: 'feed', new_round: true }, now());
  const batch = await workspace.openMany(owner, {
    urls: batchUrls('detail', 4), batchPauseMs: 0
  }, now());
  assert.equal(batch.ok, false);
  assert.equal(batch.partial, true);
  assert.equal(batch.code, 'QUOTA_EXCEEDED');
  assert.equal(batch.opened, 3);
  assert.equal(batch.skipped, 1);
  assert.equal(batch.sessions.filter(item => item.skipped === 'quota').length, 1);
  assert.equal(archive.all().filter(item => item.mode !== 'closed').length, 4);
});

test('concurrent open_many calls cannot push one workflow past its profile budget', async context => {
  const { workspace, archive, now } = fixture(context);
  const [first, second] = await Promise.all([
    workspace.openMany(owner, { urls: batchUrls('ca', 3), batchPauseMs: 0 }, now()),
    workspace.openMany(owner, { urls: batchUrls('cb', 3), batchPauseMs: 0 }, now())
  ]);
  // The first batch reserves three of the safe profile's four seats; the second sees one and
  // returns the other two as quota-skipped instead of opening them.
  assert.equal(first.opened, 3);
  assert.equal(second.opened, 1);
  assert.equal(second.code, 'QUOTA_EXCEEDED');
  assert.equal(second.sessions.filter(item => item.skipped === 'quota').length, 2);
  assert.equal(archive.all().filter(item => item.mode !== 'closed').length, 4);

  const third = await workspace.openMany(owner, { urls: batchUrls('cc', 1), batchPauseMs: 0 }, now());
  assert.equal(third.opened, 0);
  assert.equal(third.skipped, 1);
  assert.equal(archive.all().filter(item => item.mode !== 'closed').length, 4);
});

test('a permissive workflow guard cannot bypass guardBatch', async context => {
  const { workspace, safety } = fixture(context);
  safety.challenge({ owner, session: 'session-1', origin: 'https://www.xiaohongshu.com' });
  let called = 0;
  await assert.rejects(
    workspace.openMany(owner, { urls: batchUrls('bypass', 2), newRound: true }, 1_000_000, {
      guard: async () => { called += 1; }
    }),
    error => error.code === 'COOLDOWN'
  );
  assert.equal(called, 0);
});

test('an active cooldown rejects a whole open_many batch before any tab is reserved', async context => {
  const { workspace, bridge, safety } = fixture(context);
  safety.challenge({ owner: other, session: 'session-1', origin: 'https://www.xiaohongshu.com' });
  const calls = bridge.calls.length;
  await assert.rejects(
    workspace.openMany(owner, { urls: batchUrls('cooldown', 3), newRound: true }, 1_000_000),
    error => error.code === 'COOLDOWN' &&
      error.details.reason === 'challenge' &&
      error.details.remainingMs > 0
  );
  assert.equal(bridge.calls.length, calls);
  assert.equal(safety.status(owner).stopped, false);
});

test('stop-all rejects open_many while close still works', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const first = await workspace.open(owner, { url: 'https://fixture.test/one', name: '停止', new_round: true }, now());
  const second = await workspace.open(owner, { url: 'https://fixture.test/two' }, now());
  safety.stop(owner, { reason: 'challenge' });

  await assert.rejects(
    workspace.openMany(owner, { urls: batchUrls('stopped', 2), batchPauseMs: 0 }, now()),
    error => error.code === 'STOPPED'
  );
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 2);

  // Cleanup is exempt from stop-all: close_many never asks the governor.
  const closed = await workspace.closeMany({ owner }, { sessions: [first.id, second.id] });
  assert.equal(closed.ok, true);
  assert.equal(closed.closed, 2);
  assert.equal(safety.stopped(owner), true);
  assert.equal(safety.status(owner).navigationsLastMinute, 2);
});

test('read_many only gates on stop/cooldown and never charges a navigation token', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const tabs = [];
  for (let index = 0; index < 4; index++)
    tabs.push(await workspace.open(owner, {
      url: `https://fixture.test/read/${index}`, name: '读取', ...(index === 0 ? { new_round: true } : {})
    }, now()));
  assert.equal(safety.status(owner).navigationsLastMinute, 4);

  const read = await workspace.readMany({ owner }, { sessions: tabs.map(tab => tab.id) });
  assert.equal(read.ok, true);
  assert.equal(read.results.filter(item => item.ok).length, 4);
  assert.equal(bridge.calls.filter(call => call.action === 'read').length, 4);
  // The burst is still fully spent: reads did not add tokens or window slots.
  assert.equal(safety.status(owner).navigationsLastMinute, 4);
  await assert.rejects(
    workspace.open(owner, { url: 'https://fixture.test/read/next' }, now()),
    error => error.code === 'RATE_LIMITED'
  );
});

test('read_many stops scheduling when a challenge has set the cooldown', async context => {
  const { workspace, safety, now } = fixture(context);
  const risky = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '冷却', new_round: true
  }, now());
  safety.challenge({ owner, session: risky.id, origin: 'https://www.xiaohongshu.com' });
  // Lift stop-all to isolate the persistent cooldown; the read gate still refuses the batch.
  safety.resume(owner);
  const read = await workspace.readMany({ owner }, { sessions: [risky.id] });
  assert.equal(read.ok, false);
  assert.equal(read.stopped, true);
  assert.equal(read.code, 'COOLDOWN');
  assert.equal(read.results[0].skipped, 'stopped');
});

test('a quota re-check after the guard refunds the navigation it charged', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const seeded = 'c'.repeat(32), single = 'd'.repeat(32);
  for (const who of [seeded, owner, single])
    safety.selectProfile(who, { profile: 'fast', allowFast: true });
  const nine = await workspace.openMany(seeded, {
    urls: batchUrls('seed', 9), newRound: true, batchPauseMs: 0
  }, now());
  assert.equal(nine.opened, 9);

  // The batch charges its navigation, then blocks in the workflow guard while an ordinary open
  // takes the host's last slot. The re-check drops the claim; the charge must be returned.
  let enterGuard, releaseGuard;
  const entered = new Promise(resolve => { enterGuard = resolve; });
  const gate = new Promise(resolve => { releaseGuard = resolve; });
  const batch = workspace.openMany(owner, { urls: ['https://fixture.test/recheck/0'] }, now(), {
    guard: async () => { enterGuard(); await gate; }
  });
  await entered;
  await workspace.open(single, { url: 'https://fixture.test/single/0', name: '单开', new_round: true }, now());
  releaseGuard();

  const result = await batch;
  assert.equal(result.opened, 0);
  assert.equal(result.code, 'QUOTA_EXCEEDED');
  assert.equal(result.sessions[0].skipped, 'quota');
  // Nine seeded opens plus the single open remain in the window; the batch's charge is gone.
  assert.equal(safety.status(owner).navigationsLastMinute, 10);
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 10);
});

test('concurrent open_many across owners stays inside the host-wide 120/minute window', async context => {
  const { workspace, safety, bridge, now, advance } = fixture(context);
  safety.selectProfile(owner, { profile: 'fast', allowFast: true });
  safety.selectProfile(other, { profile: 'fast', allowFast: true });
  let capped = null;
  for (let round = 0; round < 16 && !capped; round++) {
    const [first, second] = await Promise.all([
      workspace.openMany(owner, { urls: batchUrls(`a${round}`, 5), batchPauseMs: 0 }, now()),
      workspace.openMany(other, { urls: batchUrls(`b${round}`, 5), batchPauseMs: 0 }, now())
    ]);
    capped = [first, second].find(item => item.code === 'INVALID_REQUEST') || null;
    if (capped) break;
    assert.equal(first.opened, 5);
    assert.equal(second.opened, 5);
    await workspace.closeMany({ owner }, { sessions: first.sessions.map(item => item.id) });
    await workspace.closeMany({ owner: other }, { sessions: second.sessions.map(item => item.id) });
    advance(4_000);
  }
  assert.ok(capped, 'the 120/minute window never rejected a batch');
  assert.match(capped.error, /hard limit of 120\/minute/);
  assert.equal(capped.opened, 0);
  // Nothing opened, so this is a whole-call rejection rather than a partial batch.
  assert.notEqual(capped.partial, true);
  // Twelve full rounds of ten opens fill the window exactly; the next open is the one that
  // cannot be charged, so the host never records more than the hard cap.
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, hardMaxNavigationsPerMinute);
  assert.equal(safety.status(owner).navigationsLastMinute, hardMaxNavigationsPerMinute);
  const opens = bridge.calls.filter(call => call.action === 'open').map(call => call.at);
  for (const at of opens)
    assert.ok(opens.filter(other => other > at - 60_000 && other <= at).length <= hardMaxNavigationsPerMinute);
});
