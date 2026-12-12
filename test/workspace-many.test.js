import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspace } from '../src/workspace.js';
import { createRpc } from '../src/rpc.js';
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

// The fake bridge yields once per read/open so parallel lanes are observably in flight.
function fakeBridge({ onRead, onOpen, onClose, onUngroup } = {}) {
  const calls = [];
  const stats = { readInflight: 0, readPeak: 0, openInflight: 0, openPeak: 0 };
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const outcome = (value) => {
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    ws: {},
    calls,
    stats,
    async call(session, action, args = {}) {
      calls.push({ session, action, args });
      if (action === 'open') {
        stats.openInflight += 1;
        stats.openPeak = Math.max(stats.openPeak, stats.openInflight);
        try {
          await turn();
          return outcome(onOpen?.(args)) || { mode: 'agent', windowId: 1, keepLive: Boolean(args.keepLive) };
        } finally {
          stats.openInflight -= 1;
        }
      }
      if (action === 'read') {
        stats.readInflight += 1;
        stats.readPeak = Math.max(stats.readPeak, stats.readInflight);
        try {
          await turn();
          return outcome(onRead?.(session, args)) || {
            title: `title-${session.slice(0, 8)}`,
            url: `https://fixture.test/page/${session.slice(0, 8)}?xsec_token=` + 'abc123',
            text: 'body text',
            readyState: 'complete',
            truncated: false
          };
        } finally {
          stats.readInflight -= 1;
        }
      }
      if (action === 'close') {
        return outcome(onClose?.(session)) || { mode: 'closed' };
      }
      if (action === 'ungroup') return outcome(onUngroup?.(session)) || { mode: 'human', ungrouped: true };
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'keep_live') return { keepLive: Boolean(args.enabled) };
      if (action === 'snapshot') return { nodes: [] };
      return { ok: true };
    }
  };
}

// These tests cover the batch primitive's quota, ramp and guard seam, not C4 pacing. A
// permissive safety stub keeps plain opens and open_many unthrottled here; the real
// safety integration (profile pacing, cooldown, stop-all) is covered by
// test/workspace-safety.test.js and test/workspace-safety-many.test.js.
function permissiveSafety() {
  return {
    maxTabs: 10,
    status: () => ({ ok: true }),
    guardBatch: () => ({ profile: 'test', maxTabs: 10, maxDetailTabs: 10, navigationsPerMinute: 120 }),
    guardNavigation: async () => ({ profile: 'test', waitedMs: 0 }),
    refundNavigation: () => ({ navigationsLastMinute: 0 }),
    assertNotStopped() {},
    assertHumanized() {},
    challenge: () => ({
      stopped: true, cooldownUntil: new Date(Date.now() + 86_400_000).toISOString(), persisted: true
    }),
    resume() {},
    stopped: () => false
  };
}

function fixture(env = {}, bridgeOptions = {}) {
  const archive = memoryArchive(), bridge = fakeBridge(bridgeOptions);
  let current = 1000;
  const sleeps = [];
  const workspace = createWorkspace({
    archive, bridge, safety: permissiveSafety(),
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10', ...env }),
    now: () => current,
    sleep: async ms => {
      sleeps.push({ ms, opens: bridge.calls.filter(call => call.action === 'open').length });
    }
  });
  return {
    archive, bridge, workspace, sleeps,
    at: value => { current = value; },
    advance: value => { current += value; },
    now: () => current
  };
}

const owner = 'a'.repeat(32);

async function seed(workspace, count, now) {
  const ids = [];
  for (let index = 0; index < count; index++)
    ids.push((await workspace.open(owner, {
      url: `https://fixture.test/page-${index}`, name: '批量读取', new_round: index === 0
    }, now())).id);
  return ids;
}

test('read_many reads ten sessions in parallel and keeps input order', async () => {
  const { workspace, bridge, now } = fixture();
  const ids = await seed(workspace, 10, now);
  const result = await workspace.readMany({ owner }, { sessions: ids, concurrency: 10 });
  assert.equal(result.ok, true);
  assert.equal(result.count, 10);
  assert.equal(result.concurrency, 10);
  assert.equal(result.errors, 0);
  assert.equal(result.skipped, 0);
  assert.equal(bridge.stats.readPeak, 10);
  assert.deepEqual(result.results.map(item => item.session), ids);
  for (const item of result.results) {
    assert.equal(item.ok, true);
    assert.equal(item.text, 'body text');
    assert.equal(item.truncated, false);
    assert.match(item.url, /xsec_token=redacted/);
  }
  assert.equal(result.results[0].title, `title-${ids[0].slice(0, 8)}`);
  const defaults = await workspace.readMany({ owner }, { sessions: ids.slice(0, 2) });
  assert.equal(defaults.concurrency, 2);
});

test('read_many isolates one failing session and keeps the rest', async () => {
  let failing;
  const { workspace, now } = fixture({}, {
    onRead: session => session === failing
      ? Object.assign(new Error('Document changed'), { code: 'DOCUMENT_CHANGED' })
      : undefined
  });
  const ids = await seed(workspace, 3, now);
  failing = ids[1];
  const result = await workspace.readMany({ owner }, { sessions: ids });
  assert.equal(result.ok, true);
  assert.equal(result.errors, 1);
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[1].ok, false);
  assert.equal(result.results[1].code, 'DOCUMENT_CHANGED');
  assert.equal(result.results[2].ok, true);
});

test('read_many and close_many skip a human-held tab', async () => {
  const { workspace, bridge, now } = fixture();
  const ids = await seed(workspace, 2, now);
  workspace.bridgeEvent({ type: 'event', session: ids[1], mode: 'human' });

  const read = await workspace.readMany({ owner }, { sessions: ids });
  assert.equal(read.ok, true);
  assert.equal(read.skipped, 1);
  assert.equal(read.results[1].skipped, 'human');
  assert.equal(read.results[0].ok, true);
  assert.equal(bridge.calls.filter(call => call.action === 'read' && call.session === ids[1]).length, 0);

  const close = await workspace.closeMany({ owner }, { sessions: ids });
  assert.equal(close.ok, true);
  assert.deepEqual([close.closed, close.skipped, close.failed], [1, 1, 0]);
  assert.equal(close.results[1].skipped, 'human');
  assert.equal((await workspace.inspect({ owner }, ids[1])).mode, 'human');
});

test('close_many reports hard failures and treats already-closed tabs as skipped', async () => {
  let refusing;
  const { workspace, bridge, now } = fixture({}, {
    onClose: session => session === refusing
      ? Object.assign(new Error('Close failed'), { code: 'ACTION_FAILED' })
      : undefined
  });
  const ids = await seed(workspace, 2, now);
  refusing = ids[1];
  const first = await workspace.closeMany({ owner }, { sessions: ids });
  assert.equal(first.ok, false);
  assert.deepEqual([first.closed, first.skipped, first.failed], [1, 0, 1]);
  assert.equal(first.results[1].code, 'ACTION_FAILED');
  assert.equal((await workspace.inspect({ owner }, ids[0])).mode, 'closed');
  assert.equal((await workspace.inspect({ owner }, ids[1])).mode, 'agent');

  const second = await workspace.closeMany({ owner }, { sessions: [ids[0]] });
  assert.equal(second.ok, true);
  assert.deepEqual([second.closed, second.skipped, second.failed], [0, 1, 0]);
  assert.equal(second.results[0].skipped, 'closed');
  assert.equal(bridge.calls.filter(call => call.action === 'close').length, 2);
});

test('close_many can attempt a human-held tab and reports HUMAN_CONTROL', async () => {
  const { workspace, now } = fixture();
  const ids = await seed(workspace, 1, now);
  workspace.bridgeEvent({ type: 'event', session: ids[0], mode: 'human' });
  const result = await workspace.closeMany({ owner }, { sessions: ids, keepHuman: false });
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].code, 'HUMAN_CONTROL');
});

test('read_many retries DOCUMENT_LOADING with a bounded wait', async () => {
  let attempts = 0;
  const { workspace, sleeps, now } = fixture({}, {
    onRead: () => (++attempts < 3
      ? Object.assign(new Error('Document loading'), { code: 'DOCUMENT_LOADING' })
      : undefined)
  });
  const ids = await seed(workspace, 1, now);
  const result = await workspace.readMany({ owner }, { sessions: ids });
  assert.equal(result.ok, true);
  assert.equal(result.results[0].ok, true);
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps.map(item => item.ms), [250, 250]);
});

test('read_many gives up after the loading retry budget', async () => {
  let attempts = 0;
  const { workspace, now } = fixture({}, {
    onRead: () => {
      attempts += 1;
      return Object.assign(new Error('Document loading'), { code: 'DOCUMENT_LOADING' });
    }
  });
  const ids = await seed(workspace, 1, now);
  const result = await workspace.readMany({ owner }, { sessions: ids });
  assert.equal(result.ok, true);
  assert.equal(result.errors, 1);
  assert.equal(result.results[0].code, 'DOCUMENT_LOADING');
  assert.equal(attempts, 13);
});

test('read_many caps each read, the whole batch and can omit text', async () => {
  const { workspace, now } = fixture({}, {
    onRead: () => ({
      title: 't', url: 'https://fixture.test/x', text: 'x'.repeat(20), readyState: 'complete'
    })
  });
  const ids = await seed(workspace, 2, now);
  const capped = await workspace.readMany({ owner }, { sessions: ids, maxChars: 5 });
  assert.equal(capped.results[0].text, 'xxxxx');
  assert.equal(capped.results[0].truncated, true);
  assert.equal(capped.truncated, undefined);
  const hidden = await workspace.readMany({ owner }, { sessions: ids, includeText: false });
  assert.equal('text' in hidden.results[0], false);
});

test('read_many truncates the batch payload in input order', async () => {
  const { workspace, now } = fixture({}, {
    onRead: () => ({
      title: 't', url: 'https://fixture.test/x', text: 'x'.repeat(60000), readyState: 'complete'
    })
  });
  const ids = await seed(workspace, 2, now);
  const result = await workspace.readMany({ owner }, { sessions: ids, maxChars: 100000 });
  assert.equal(result.truncated, true);
  assert.equal(result.results[0].text.length, 60000);
  assert.equal(result.results[0].truncated, false);
  assert.equal(result.results[1].text.length, 40000);
  assert.equal(result.results[1].truncated, true);
});

test('read_many stops scheduling new reads after CHALLENGE', async () => {
  let reads = 0;
  const { workspace, bridge, now } = fixture({}, {
    onRead: () => {
      reads += 1;
      return Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE' });
    }
  });
  const ids = await seed(workspace, 3, now);
  const before = bridge.calls.filter(call => call.action === 'read').length;
  const result = await workspace.readMany({ owner }, { sessions: ids, concurrency: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.challenge, true);
  assert.equal(result.stopped, true);
  assert.equal(result.results[0].code, 'CHALLENGE');
  assert.equal(result.results[1].skipped, 'stopped');
  assert.equal(result.results[2].skipped, 'stopped');
  assert.equal(reads, 1);
  assert.equal(bridge.calls.filter(call => call.action === 'read').length - before, 1);
});

test('read_many failFast stops after the first item error', async () => {
  let reads = 0;
  const { workspace, now } = fixture({}, {
    onRead: () => {
      reads += 1;
      return Object.assign(new Error('Document changed'), { code: 'DOCUMENT_CHANGED' });
    }
  });
  const ids = await seed(workspace, 3, now);
  const result = await workspace.readMany({ owner }, { sessions: ids, concurrency: 1, failFast: true });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(reads, 1);
  assert.equal(result.results[1].skipped, 'stopped');
});

test('batch methods expose the workflow guard and concurrency seam', async () => {
  const { workspace, bridge, now } = fixture();
  const ids = await seed(workspace, 4, now);
  const guards = [];
  const guarded = await workspace.readMany({ owner }, { sessions: ids }, {
    guard: payload => {
      guards.push(payload);
      throw Object.assign(new Error('Challenge detected'), { code: 'CHALLENGE' });
    }
  });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.stopped, true);
  assert.equal(guarded.code, 'CHALLENGE');
  assert.ok(guarded.results.every(item => item.skipped === 'stopped'));
  assert.deepEqual(guards[0], { action: 'read', count: 0 });
  assert.equal(bridge.calls.filter(call => call.action === 'read').length, 0);

  const limited = await workspace.readMany({ owner }, { sessions: ids, concurrency: 4 },
    { maxConcurrency: 2 });
  assert.equal(limited.concurrency, 2);
  assert.equal(bridge.stats.readPeak, 2);
});

test('open_many calls the guard before every open with count 1', async () => {
  const { workspace, now } = fixture();
  const guards = [];
  const urls = Array.from({ length: 10 }, (_, index) => `https://fixture.test/guard/${index}`);
  const result = await workspace.openMany(owner, {
    urls, ramp: [3, 6, 9], batchPauseMs: 10
  }, now(), { guard: payload => { guards.push(payload); } });
  assert.equal(result.ok, true);
  assert.equal(result.opened, 10);
  assert.equal(guards.length, 10);
  assert.ok(guards.every(item => item.action === 'open' && item.count === 1));
});

test('concurrent open_many calls share one host-wide tab quota', async () => {
  const { workspace, archive, now } = fixture();
  const other = 'b'.repeat(32);
  const urls = prefix => Array.from({ length: 9 },
    (_, index) => `https://fixture.test/${prefix}/${index}`);
  const [first, second] = await Promise.all([
    workspace.openMany(owner, { urls: urls('a'), newRound: true }, now()),
    workspace.openMany(other, { urls: urls('b'), newRound: true }, now())
  ]);
  const active = archive.all().filter(item => item.mode !== 'closed');
  assert.equal(active.length, 10);
  assert.equal(first.opened + second.opened, 10);
  const full = first.ok ? first : second;
  const partial = first.ok ? second : first;
  assert.equal(full.ok, true);
  assert.equal(full.opened, 9);
  assert.equal(partial.ok, false);
  assert.equal(partial.partial, true);
  assert.equal(partial.code, 'QUOTA_EXCEEDED');
  assert.equal(partial.opened, 1);
  assert.equal(partial.skipped, 8);
  assert.equal(partial.sessions.filter(item => item.skipped === 'quota').length, 8);
});

test('concurrent open_many charges the guard once per actual open', async () => {
  const { workspace, archive, now } = fixture();
  const other = 'b'.repeat(32);
  const guards = [];
  const guard = async payload => {
    guards.push(payload);
    await new Promise(resolve => setImmediate(resolve));
  };
  const urls = prefix => Array.from({ length: 9 },
    (_, index) => `https://fixture.test/${prefix}/${index}`);
  const [first, second] = await Promise.all([
    workspace.openMany(owner, { urls: urls('ga'), newRound: true }, now(), { guard }),
    workspace.openMany(other, { urls: urls('gb'), newRound: true }, now(), { guard })
  ]);
  assert.equal(first.opened + second.opened, 10);
  assert.equal(guards.length, first.opened + second.opened);
  assert.ok(guards.every(item => item.action === 'open' && item.count === 1));
  assert.equal(archive.all().filter(item => item.mode !== 'closed').length, 10);
});

test('a single open during the guard wait cannot push the host past ten tabs', async () => {
  const { workspace, archive, now } = fixture();
  const seeded = 'c'.repeat(32);
  const single = 'd'.repeat(32);
  for (let index = 0; index < 9; index++)
    await workspace.open(seeded, {
      url: `https://fixture.test/seed/${index}`, name: '预置', new_round: index === 0
    }, now());
  assert.equal(archive.all().filter(item => item.mode !== 'closed').length, 9);

  let enterGuard;
  const guardEntered = new Promise(resolve => { enterGuard = resolve; });
  let releaseGuard;
  const guardGate = new Promise(resolve => { releaseGuard = resolve; });
  const batch = workspace.openMany(owner, {
    urls: ['https://fixture.test/batch/0']
  }, now(), {
    guard: async () => {
      enterGuard();
      await guardGate;
    }
  });
  await guardEntered;
  // The ordinary open lands while the batch is inside its guard wait.
  const singleTab = await workspace.open(single, {
    url: 'https://fixture.test/single/0', name: '单开', new_round: true
  }, now());
  releaseGuard();
  const result = await batch;
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.code, 'QUOTA_EXCEEDED');
  assert.equal(result.opened, 0);
  assert.equal(result.sessions[0].skipped, 'quota');
  const active = archive.all().filter(item => item.mode !== 'closed');
  assert.equal(active.length, 10);
  assert.ok(active.some(item => item.id === singleTab.id));
});

test('open_many returns quota-skipped partial results when the host budget is full', async () => {
  const { workspace, archive, bridge, now } = fixture();
  const other = 'b'.repeat(32);
  const ten = Array.from({ length: 10 }, (_, index) => `https://fixture.test/full/${index}`);
  const filled = await workspace.openMany(owner, { urls: ten, newRound: true }, now());
  assert.equal(filled.opened, 10);

  const five = Array.from({ length: 5 }, (_, index) => `https://fixture.test/more/${index}`);
  const before = bridge.calls.filter(call => call.action === 'open').length;
  const blocked = await workspace.openMany(other, { urls: five, newRound: true }, now());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.partial, true);
  assert.equal(blocked.code, 'QUOTA_EXCEEDED');
  assert.equal(blocked.opened, 0);
  assert.equal(blocked.skipped, 5);
  assert.ok(blocked.sessions.every(item => item.skipped === 'quota'));
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, before);

  await workspace.closeMany({ owner }, { sessions: filled.sessions.map(item => item.id) });
  assert.equal(archive.all().filter(item => item.mode !== 'closed').length, 0);
  const reopened = await workspace.openMany(other, { urls: five }, now());
  assert.equal(reopened.ok, true);
  assert.equal(reopened.opened, 5);
});

test('open_many opens same-origin tabs in ramp waves with one referrer', async () => {
  const { workspace, bridge, sleeps, now } = fixture();
  const urls = Array.from({ length: 10 },
    (_, index) => `https://fixture.test/note/${index}?xsec_token=` + `secret-${index}`);
  const result = await workspace.openMany(owner, {
    urls, name: '首页详情', newRound: true, referrer: 'https://fixture.test/explore',
    ramp: [3, 6, 9], concurrency: 9, batchPauseMs: 500
  }, now());
  assert.equal(result.ok, true);
  assert.equal(result.opened, 10);
  assert.equal(result.failed, 0);
  assert.equal(result.sessions.length, 10);
  assert.deepEqual(result.sessions.map(item => item.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(result.sessions.every(item => item.ok));
  assert.ok(result.sessions.every(item => /xsec_token=redacted/.test(item.url)));
  assert.deepEqual(sleeps.map(item => [item.ms, item.opens]), [[500, 3], [500, 9]]);
  assert.equal(bridge.stats.openPeak, 6);
  const opens = bridge.calls.filter(call => call.action === 'open');
  assert.equal(opens.length, 10);
  assert.ok(opens.every(call => call.args.referrer === 'https://fixture.test/explore'));
  for (const item of result.sessions)
    assert.equal((await workspace.inspect({ owner }, item.id)).roundId, result.roundId);
});

test('open_many opens the original URL but returns redacted query and fragment values', async () => {
  const { workspace, bridge, now } = fixture();
  const raw = 'https://fixture.test/note/1?code=code-secret&note=42#access_token=hash-secret';
  const result = await workspace.openMany(owner, { urls: [raw], newRound: true }, now());
  assert.equal(result.ok, true);
  assert.match(result.sessions[0].url, /code=redacted/);
  assert.match(result.sessions[0].url, /note=42/);
  assert.match(result.sessions[0].url, /#access_token=redacted/);
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.equal(bridge.calls.find(call => call.action === 'open').args.url, raw);
});

test('open_many requires a same-origin referrer on high-risk sites', async () => {
  const { workspace, bridge, now } = fixture();
  const urls = ['https://www.xiaohongshu.com/explore/1', 'https://www.xiaohongshu.com/explore/2'];
  await assert.rejects(workspace.openMany(owner, { urls }, now()),
    error => error.code === 'INVALID_REQUEST');
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 0);
  const opened = await workspace.openMany(owner, {
    urls, referrer: 'https://www.xiaohongshu.com/explore', newRound: true
  }, now());
  assert.equal(opened.ok, true);
  assert.ok(bridge.calls.filter(call => call.action === 'open')
    .every(call => call.args.referrer === 'https://www.xiaohongshu.com/explore'));
});

test('open_many rejects mixed origins and drops an invalid referrer when it is optional', async () => {
  const { workspace, bridge, now } = fixture();
  await assert.rejects(workspace.openMany(owner, {
    urls: ['https://fixture.test/a', 'https://other.test/b']
  }, now()), error => error.code === 'INVALID_REQUEST');
  await assert.rejects(workspace.openMany(owner, {
    urls: ['not-a-url']
  }, now()), /absolute HTTP/);
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 0);

  const opened = await workspace.openMany(owner, {
    urls: ['https://fixture.test/a'], referrer: 'https://other.test/feed', newRound: true
  }, now());
  assert.equal(opened.ok, true);
  const call = bridge.calls.find(item => item.action === 'open');
  assert.equal('referrer' in call.args, false);
});

test('open_many checks round and workflow quota once before opening anything', async () => {
  const { workspace, bridge, now } = fixture({ TAB_FERRE_MAX_TABS_PER_ROUND: '2' });
  await assert.rejects(workspace.openMany(owner, {
    urls: ['https://fixture.test/1', 'https://fixture.test/2', 'https://fixture.test/3']
  }, now()), error => error.code === 'QUOTA_EXCEEDED');
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 0);

  const first = await workspace.open(owner, {
    url: 'https://fixture.test/0', name: '配额', new_round: true
  }, now());
  await assert.rejects(workspace.openMany(owner, {
    urls: ['https://fixture.test/1', 'https://fixture.test/2']
  }, now()), error => error.code === 'QUOTA_EXCEEDED');
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 1);
  assert.equal((await workspace.inspect({ owner }, first.id)).mode, 'agent');

  const broader = fixture();
  await assert.rejects(broader.workspace.openMany(owner, {
    urls: ['https://fixture.test/1', 'https://fixture.test/2', 'https://fixture.test/3']
  }, broader.now(), { maxTabs: 2 }), error => error.code === 'QUOTA_EXCEEDED');
  assert.equal(broader.bridge.calls.filter(call => call.action === 'open').length, 0);
});

test('open_many cleans up the tabs it opened when one open fails', async () => {
  const { workspace, bridge, now } = fixture({}, {
    onOpen: args => (args.url.endsWith('/1')
      ? Object.assign(new Error('Open rejected'), { status: 409, code: 'ACTION_FAILED' })
      : undefined)
  });
  const urls = ['https://fixture.test/0', 'https://fixture.test/1', 'https://fixture.test/2'];
  const result = await workspace.openMany(owner, { urls, concurrency: 1, newRound: true }, now());
  assert.equal(result.ok, false);
  assert.equal(result.opened, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.stopped, true);
  assert.equal(result.sessions[1].ok, false);
  assert.equal(result.sessions[1].code, 'ACTION_FAILED');
  assert.match(result.sessions[1].id, /^[0-9a-f-]{36}$/);
  assert.equal(result.sessions[2].skipped, 'stopped');
  assert.deepEqual(result.cleanup, { policy: 'close_opened', closed: 1, failed: 0 });
  assert.equal(bridge.calls.filter(call => call.action === 'close').length, 1);
  assert.equal((await workspace.inspect({ owner }, result.sessions[0].id)).mode, 'closed');
});

test('open_many can keep opened tabs after a failure when asked', async () => {
  const { workspace, bridge, now } = fixture({}, {
    onOpen: args => (args.url.endsWith('/1')
      ? Object.assign(new Error('Open rejected'), { status: 409, code: 'ACTION_FAILED' })
      : undefined)
  });
  const urls = ['https://fixture.test/0', 'https://fixture.test/1'];
  const result = await workspace.openMany(owner, {
    urls, concurrency: 1, newRound: true, cleanup: 'keep_opened'
  }, now());
  assert.equal(result.ok, false);
  assert.deepEqual(result.cleanup, { policy: 'keep_opened', closed: 0, failed: 0 });
  assert.equal(bridge.calls.filter(call => call.action === 'close').length, 0);
  assert.equal((await workspace.inspect({ owner }, result.sessions[0].id)).mode, 'agent');
});

test('open_many hard-caps batches at ten tabs regardless of round quota', async () => {
  const { workspace, bridge, now } = fixture({ TAB_FERRE_MAX_TABS_PER_ROUND: '20' });
  await assert.rejects(workspace.openMany(owner, {
    urls: Array.from({ length: 11 }, (_, index) => `https://fixture.test/${index}`)
  }, now()), /Invalid urls/);
  await assert.rejects(workspace.openMany(owner, {
    urls: ['https://fixture.test/0'], concurrency: 11
  }, now()), /Invalid concurrency/);
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 0);

  const ten = Array.from({ length: 10 }, (_, index) => `https://fixture.test/${index}`);
  const result = await workspace.openMany(owner, { urls: ten, newRound: true }, now());
  assert.equal(result.opened, 10);
  assert.ok(result.sessions.every(item => item.ok));
  assert.equal(result.concurrency, 9);
  assert.ok(bridge.stats.openPeak <= 10);

  const capped = fixture();
  const filled = await capped.workspace.openMany(owner, {
    urls: ten, newRound: true
  }, capped.now());
  assert.equal(filled.opened, 10);
  await assert.rejects(capped.workspace.open(owner, { url: 'https://fixture.test/10' }, capped.now()),
    error => error.code === 'QUOTA_EXCEEDED');
});

test('open_many stops through the workflow guard before opening', async () => {
  const { workspace, bridge, now } = fixture();
  const result = await workspace.openMany(owner, {
    urls: ['https://fixture.test/0', 'https://fixture.test/1']
  }, now(), {
    guard: () => { throw Object.assign(new Error('Cooldown active'), { code: 'COOLDOWN' }); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(result.code, 'COOLDOWN');
  assert.equal(result.opened, 0);
  assert.ok(result.sessions.every(item => item.skipped === 'stopped'));
  assert.equal(bridge.calls.filter(call => call.action === 'open').length, 0);
});

test('open_many honours newRound and joins every tab to the new round', async () => {
  const { workspace, now, advance } = fixture();
  const first = await workspace.open(owner, {
    url: 'https://fixture.test/old', name: '旧轮次', new_round: true
  }, now());
  advance(1);
  const result = await workspace.openMany(owner, {
    urls: ['https://fixture.test/1', 'https://fixture.test/2'], name: '新轮次', newRound: true
  }, now());
  assert.notEqual(result.roundId, first.roundId);
  assert.equal((await workspace.inspect({ owner }, first.id)).roundEnded, true);
  for (const item of result.sessions)
    assert.equal((await workspace.inspect({ owner }, item.id)).roundId, result.roundId);
});

test('rpc routes the batch actions to the workspace methods', async () => {
  const seen = [];
  const workspace = {
    openMany: (...args) => { seen.push(['openMany', ...args]); return 'open_many'; },
    readMany: (...args) => { seen.push(['readMany', ...args]); return 'read_many'; },
    closeMany: (...args) => { seen.push(['closeMany', ...args]); return 'close_many'; }
  };
  const rpc = createRpc({ workspace });
  assert.equal(await rpc({ action: 'open_many', args: { urls: ['https://a.test'] }, owner, started: 7 }),
    'open_many');
  assert.equal(await rpc({ action: 'read_many', args: { sessions: [] }, owner }), 'read_many');
  assert.equal(await rpc({ action: 'close_many', args: { sessions: [] }, owner }), 'close_many');
  assert.deepEqual(seen[0], ['openMany', owner, { urls: ['https://a.test'] }, 7]);
  assert.deepEqual(seen[1], ['readMany', { owner }, { sessions: [] }]);
  assert.deepEqual(seen[2], ['closeMany', { owner }, { sessions: [] }]);
});

test('open_many reports a challenge through onChallenge so a workflow can abort siblings', async () => {
  const { workspace, now } = fixture({}, {
    onOpen: args => args.url.endsWith('/1')
      ? Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) : null
  });
  let seen = 0;
  const result = await workspace.openMany(owner, { urls: ['https://fixture.test/challenge/0', 'https://fixture.test/challenge/1'], batchPauseMs: 0 }, now(), {
    onChallenge: error => { seen++; assert.equal(error.code, 'CHALLENGE'); }
  });
  assert.equal(result.challenge, true);
  assert.equal(seen, 1);
});

test('open_many cleanup with an exhausted deadline skips tabs already closed or handed off', async () => {
  const { workspace, archive, bridge, now } = fixture({}, {
    onOpen: args => args.url.endsWith('/1')
      ? Object.assign(new Error('Challenge page detected'),
        { code: 'CHALLENGE', status: 409, details: { tier: 3, kinds: ['account_locked'] } }) : null
  });
  // The challenge handoff and sibling sweep get a real budget; by the time close_opened runs,
  // the run's shared cleanup clock is spent.
  let budgetCalls = 0;
  const result = await workspace.openMany(owner, {
    urls: ['https://fixture.test/exhausted/0', 'https://fixture.test/exhausted/1'],
    concurrency: 1, newRound: true, batchPauseMs: 0
  }, now(), { cleanupRemaining: () => (++budgetCalls <= 2 ? 1000 : 0) });
  assert.ok(budgetCalls >= 3);
  assert.equal(result.challenge, true);
  assert.equal(result.opened, 1);
  // The sweep closed the successful sibling and handed the challenged tab off; with no budget
  // left, cleanup must not report either as a residual failure.
  assert.equal(result.closedByChallenge, 1);
  assert.deepEqual([result.cleanup.closed, result.cleanup.failed], [0, 0]);
  assert.equal(result.cleanup.failures, undefined);
  assert.equal(bridge.calls.filter(call => call.action === 'close').length, 1);
  assert.equal(archive.all().filter(item => item.mode === 'human').length, 1);
});

test('open_many cleanup re-checks a tab that leaves agent control while its close is pending', async () => {
  let f;
  f = fixture({}, {
    onOpen: args => args.url.endsWith('/1')
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null,
    onClose: id => {
      // The close never resolves; the tab becomes human before the cleanup deadline fires.
      setImmediate(() => f.workspace.bridgeEvent({ type: 'event', session: id, mode: 'human' }));
      return new Promise(() => {});
    }
  });
  const began = Date.now();
  const result = await f.workspace.openMany(owner, {
    urls: ['https://fixture.test/pending/0', 'https://fixture.test/pending/1'],
    concurrency: 2, newRound: true, batchPauseMs: 0
  }, f.now(), { cleanupRemaining: () => 25 });
  assert.ok(Date.now() - began >= 20, 'cleanup waited for its bounded deadline');
  assert.equal(result.ok, false);
  assert.equal(result.opened, 1);
  // The timed-out close is not a failure once the mode re-check sees the human takeover.
  assert.deepEqual([result.cleanup.closed, result.cleanup.failed], [0, 0]);
  assert.equal(result.cleanup.timedOut, undefined);
  assert.equal(f.archive.all().filter(item => item.mode === 'human').length, 1);
});

test('open_many gives every session entry an elapsedMs, including quota skips', async () => {
  const { workspace, now } = fixture();
  const filled = await workspace.openMany(owner, {
    urls: Array.from({ length: 10 }, (_, index) => `https://fixture.test/fill/${index}`), newRound: true
  }, now());
  assert.equal(filled.opened, 10);
  const blocked = await workspace.openMany('b'.repeat(32), {
    urls: ['https://fixture.test/late/0'], newRound: true
  }, now());
  assert.equal(blocked.sessions[0].skipped, 'quota');
  assert.equal(blocked.sessions[0].elapsedMs, 0);
  assert.ok(filled.sessions.every(item => Number.isFinite(item.elapsedMs)));
});

// --- T2 redaction contract: batch result exits (AC-10/15/16/17/19/20, seeds 6-9) ---
// Every failure fixture carries a URL token in its message and nested tokens in `details`, so
// a leak shows up both in the redacted string and in the serialized result the host returns.
const leak = {
  readUrl: 'https://fixture.test/read?code=TOK_READ_A#access_token=TOK_READ_B',
  closeUrl: 'https://fixture.test/close?access_token=TOK_CLOSE',
  openUrl: 'https://fixture.test/open?code=TOK_OPEN',
  cleanupUrl: 'https://fixture.test/cleanup?access_token=TOK_CLEANUP',
  ungroupUrl: 'https://fixture.test/ungroup?code=TOK_UNGROUP'
};
const failure = (message, code) => Object.assign(new Error(message), {
  code, hasSecret: true,
  details: { token: 'TOK_DETAILS', nested: { access_token: 'TOK_NESTED' }, note: 'ok' }
});
const assertNoSeed = (result, seeds) => {
  const serialized = JSON.stringify(result);
  for (const value of seeds) assert.equal(serialized.includes(value), false, `${value} leaked: ${serialized}`);
};

test('AC-10: read_many item errors are redacted and keep code/hasSecret/counts', async () => {
  let failing;
  const { workspace, now } = fixture({}, {
    onRead: session => session === failing ? failure(`read failed at ${leak.readUrl}`, 'ACTION_FAILED') : undefined
  });
  const ids = await seed(workspace, 3, now);
  failing = ids[1];
  const result = await workspace.readMany({ owner }, { sessions: ids });
  assert.equal(result.ok, true);
  assert.equal(result.errors, 1);
  assert.equal(result.results.filter(item => item.ok).length, 2);
  const item = result.results[1];
  assert.equal(item.ok, false);
  assert.equal(item.code, 'ACTION_FAILED');
  assert.equal(item.hasSecret, true);
  assert.equal(item.details.token, 'redacted');
  assert.equal(item.details.nested.access_token, 'redacted');
  assert.equal(item.details.note, 'ok');
  assert.doesNotMatch(item.error, /TOK_READ_[AB]/);
  assertNoSeed(result, [leak.readUrl, 'TOK_READ_A', 'TOK_READ_B', 'TOK_DETAILS', 'TOK_NESTED']);
});

test('AC-10: read_many halt (guard/fail_fast) is redacted and keeps its reason/code', async () => {
  const { workspace, now } = fixture({}, {
    onRead: () => failure(`read failed at ${leak.readUrl}`, 'DOCUMENT_CHANGED')
  });
  const ids = await seed(workspace, 2, now);
  const result = await workspace.readMany({ owner }, { sessions: ids, concurrency: 1, failFast: true });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  // A fail_fast halt now exposes the same protocol fields as a guard halt: code and the
  // redacted message. The failing item keeps them too.
  assert.equal(result.code, 'DOCUMENT_CHANGED');
  assert.doesNotMatch(result.error, /TOK_READ_[AB]/);
  assert.equal(result.results[0].code, 'DOCUMENT_CHANGED');
  assert.doesNotMatch(result.results[0].error, /TOK_READ_[AB]/);
  assert.equal(result.results[1].skipped, 'stopped');
  assertNoSeed(result, ['TOK_READ_A', 'TOK_READ_B', 'TOK_DETAILS', 'TOK_NESTED']);

  const guarded = await workspace.readMany({ owner }, { sessions: ids }, {
    guard: () => {
      throw Object.assign(failure(`guard tripped at ${leak.readUrl}`, 'CHALLENGE'), {
        details: { token: 'TOK_DETAILS', cooldownUntil: '2026-12-05T00:00:00Z' }
      });
    }
  });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.stopped, true);
  assert.equal(guarded.code, 'CHALLENGE');
  assert.equal(guarded.hasSecret, true);
  assert.equal(guarded.details.token, 'redacted');
  // Non-credential detail fields survive data-mode redaction.
  assert.equal(guarded.details.cooldownUntil, '2026-12-05T00:00:00Z');
  assert.doesNotMatch(guarded.error, /TOK_READ_[AB]/);
  assertNoSeed(guarded, ['TOK_READ_A', 'TOK_READ_B', 'TOK_DETAILS', 'TOK_NESTED']);
});

test('AC-10: read_many challenge halt exposes code/error/hasSecret/details at the top level', async () => {
  const { workspace, now } = fixture({}, {
    onRead: () => Object.assign(failure(`challenge at ${leak.readUrl}`, 'CHALLENGE'), {
      details: { tier: 3, kinds: ['account_locked'], token: 'TOK_DETAILS', cooldownUntil: '2026-12-05T00:00:00Z' }
    })
  });
  const ids = await seed(workspace, 2, now);
  const result = await workspace.readMany({ owner }, { sessions: ids, concurrency: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(result.challenge, true);
  assert.equal(result.code, 'CHALLENGE');
  assert.doesNotMatch(result.error, /TOK_READ_[AB]/);
  assert.equal(result.hasSecret, true);
  assert.equal(result.details.token, 'redacted');
  // The challenge handler adds its own structured fields; they survive data-mode redaction.
  assert.equal(result.details.reason, 'challenge');
  assert.equal(result.details.stopped, true);
  assert.ok(Number.isInteger(result.details.queuedTabs));
  assertNoSeed(result, ['TOK_READ_A', 'TOK_READ_B', 'TOK_DETAILS', 'TOK_NESTED']);
});

test('AC-10: close_many item errors are redacted and keep code/hasSecret/counts', async () => {
  let refusing;
  const { workspace, now } = fixture({}, {
    onClose: session => session === refusing ? failure(`close failed at ${leak.closeUrl}`, 'ACTION_FAILED') : undefined
  });
  const ids = await seed(workspace, 2, now);
  refusing = ids[1];
  const result = await workspace.closeMany({ owner }, { sessions: ids });
  assert.equal(result.ok, false);
  assert.deepEqual([result.closed, result.skipped, result.failed], [1, 0, 1]);
  const item = result.results[1];
  assert.equal(item.code, 'ACTION_FAILED');
  assert.equal(item.hasSecret, true);
  assert.equal(item.details.token, 'redacted');
  assert.doesNotMatch(item.error, /TOK_CLOSE/);
  assertNoSeed(result, ['TOK_CLOSE', 'TOK_DETAILS', 'TOK_NESTED']);
});

test('AC-10: close_many keeps UNKNOWN_SESSION for an unknown id after redaction', async () => {
  const { workspace, now } = fixture();
  await seed(workspace, 1, now);
  const result = await workspace.closeMany({ owner }, { sessions: ['f'.repeat(36)] });
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].code, 'UNKNOWN_SESSION');
  assert.equal(result.results[0].error, 'Unknown session');
});

test('AC-10: open_many halt, item failure and cleanup failures are redacted', async () => {
  const { workspace, now } = fixture({}, {
    onOpen: args => (args.url.endsWith('/1')
      ? failure(`open blocked at ${leak.openUrl}`, 'ACTION_FAILED')
      : undefined),
    onClose: () => failure(`cleanup failed at ${leak.cleanupUrl}`, 'ACTION_FAILED')
  });
  const urls = ['https://fixture.test/0', 'https://fixture.test/1', 'https://fixture.test/2'];
  const result = await workspace.openMany(owner, { urls, concurrency: 1, newRound: true }, now());
  assert.equal(result.ok, false);
  assert.equal(result.opened, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.stopped, true);
  assert.equal(result.sessions[2].skipped, 'stopped');
  assert.equal(result.code, 'ACTION_FAILED');
  assert.doesNotMatch(result.error, /TOK_OPEN/);
  const failed = result.sessions[1];
  assert.equal(failed.code, 'ACTION_FAILED');
  assert.equal(failed.hasSecret, true);
  assert.equal(failed.details.token, 'redacted');
  assert.equal(failed.details.nested.access_token, 'redacted');
  assert.equal(failed.details.note, 'ok');
  assert.equal(result.cleanup.failed, 2);
  for (const failureItem of result.cleanup.failures) {
    assert.equal(failureItem.code, 'ACTION_FAILED');
    assert.equal(failureItem.hasSecret, true);
    assert.equal(failureItem.details.token, 'redacted');
    assert.doesNotMatch(failureItem.error, /TOK_CLEANUP/);
  }
  assertNoSeed(result, [leak.openUrl, leak.cleanupUrl, 'TOK_OPEN', 'TOK_CLEANUP', 'TOK_DETAILS', 'TOK_NESTED']);
});

test('AC-10: open_many exposes hasSecret/details on a guard halt', async () => {
  const { workspace, now } = fixture();
  const result = await workspace.openMany(owner, {
    urls: ['https://fixture.test/0'], newRound: true
  }, now(), {
    guard: () => {
      throw Object.assign(new Error(`cooldown at ${leak.openUrl}`), {
        code: 'COOLDOWN', hasSecret: true,
        details: { cooldownUntil: '2026-12-05T00:00:00Z', token: 'TOK_OPEN_DETAIL' }
      });
    }
  });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(result.code, 'COOLDOWN');
  assert.equal(result.hasSecret, true);
  assert.equal(result.details.token, 'redacted');
  assert.equal(result.details.cooldownUntil, '2026-12-05T00:00:00Z');
  assert.doesNotMatch(result.error, /TOK_OPEN/);
  assertNoSeed(result, ['TOK_OPEN', 'TOK_OPEN_DETAIL']);
});

test('AC-10: open_many cleanup keeps the producer code/hasSecret/details', async () => {
  for (const code of ['TAB_BUSY', 'NO_SUCH_TAB']) {
    const { workspace, now } = fixture({}, {
      onOpen: args => (args.url.endsWith('/1')
        ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED' })
        : undefined),
      onClose: () => Object.assign(new Error(`cleanup at ${leak.cleanupUrl}`), {
        code, hasSecret: true, details: { token: 'TOK_CLEANUP_DETAIL' }
      })
    });
    const urls = ['https://fixture.test/0', 'https://fixture.test/1'];
    const result = await workspace.openMany(owner, { urls, concurrency: 1, newRound: true }, now());
    assert.equal(result.ok, false);
    assert.equal(result.cleanup.failed, 2);
    for (const failureItem of result.cleanup.failures) {
      assert.equal(failureItem.code, code);
      assert.equal(failureItem.hasSecret, true);
      assert.equal(failureItem.details.token, 'redacted');
      assert.doesNotMatch(failureItem.error, /TOK_CLEANUP/);
    }
    assertNoSeed(result, [leak.cleanupUrl, 'TOK_CLEANUP_DETAIL']);
  }
});

test('AC-10: open_many cleanup timeout still reports OUTCOME_UNKNOWN', async () => {
  const { workspace, now } = fixture({}, {
    onOpen: args => (args.url.endsWith('/1')
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED' })
      : undefined),
    onClose: () => new Promise(() => {})
  });
  const result = await workspace.openMany(owner, {
    urls: ['https://fixture.test/0', 'https://fixture.test/1'],
    concurrency: 2, newRound: true, batchPauseMs: 0
  }, now(), { cleanupRemaining: () => 25 });
  assert.equal(result.cleanup.timedOut, true);
  assert.equal(result.cleanup.failures.length, 2);
  for (const failureItem of result.cleanup.failures) {
    assert.equal(failureItem.code, 'OUTCOME_UNKNOWN');
    assert.equal(failureItem.error, 'close timed out');
    assert.equal('hasSecret' in failureItem, false);
    assert.equal('details' in failureItem, false);
  }
});

test('AC-14: archive close/round errors are redacted before they reach state', async () => {
  const { workspace, archive, now } = fixture({}, {
    onClose: () => failure(`close failed at ${leak.closeUrl}`, 'ACTION_FAILED'),
    onUngroup: () => failure(`ungroup failed at ${leak.ungroupUrl}`, 'ACTION_FAILED')
  });
  const agent = await workspace.open(owner, { url: 'https://fixture.test/a', name: 'n', new_round: true }, now());
  const human = await workspace.open(owner, { url: 'https://fixture.test/h', name: 'n' }, now());
  workspace.bridgeEvent({ type: 'event', session: human.id, mode: 'human' });
  const result = await workspace.endRound(owner);
  assert.equal(result.failed, 2);
  assert.equal(result.failures.length, 2);
  for (const failureItem of result.failures) {
    assert.doesNotMatch(failureItem.error, /TOK_CLOSE|TOK_UNGROUP/);
  }
  assert.doesNotMatch(archive.get(agent.id).autoCloseError, /TOK_CLOSE/);
  assert.doesNotMatch(archive.get(human.id).roundEndError, /TOK_UNGROUP/);
  assertNoSeed(result, ['TOK_CLOSE', 'TOK_UNGROUP']);
  assertNoSeed({ state: [archive.get(agent.id), archive.get(human.id)] }, ['TOK_CLOSE', 'TOK_UNGROUP']);
});

test('AC-14: re-redacting an already redacted auto-close error is idempotent', async () => {
  const { workspace, archive, now } = fixture({}, {
    onClose: () => failure(`close failed at ${leak.closeUrl}`, 'ACTION_FAILED')
  });
  const session = await workspace.open(owner, { url: 'https://fixture.test/a', name: 'n', new_round: true }, now());
  const first = await workspace.endRound(owner);
  const once = archive.get(session.id).autoCloseError;
  assert.equal(first.failed, 1);
  assert.doesNotMatch(once, /TOK_CLOSE/);
  assert.equal(first.failures[0].error, once);
  // A retry reuses the stored message; re-redacting it must leave it byte-identical.
  const second = await workspace.endRound(owner);
  assert.equal(second.failed, 1);
  assert.equal(second.failures[0].error, once);
  assert.equal(archive.get(session.id).autoCloseError, once);
});

test('AC-17: read_many redacts text before truncating and leaves title verbatim', async () => {
  const { workspace, now } = fixture({}, {
    onRead: () => ({
      title: 'title token=TOK_TITLE',
      url: 'https://fixture.test/page?xsec_token=TOK_URL',
      text: 'prefix token=TOK_TEXT suffix',
      readyState: 'complete'
    })
  });
  const ids = await seed(workspace, 1, now);
  const result = await workspace.readMany({ owner }, { sessions: ids });
  const item = result.results[0];
  assert.equal(item.title, 'title token=TOK_TITLE');
  assert.equal(item.text, 'prefix token=redacted suffix');
  assert.match(item.url, /xsec_token=redacted/);

  // Redact-then-truncate, discriminating case: the raw text is 62 chars and the token starts
  // inside the first 25, so cutting first would leave `token=AAA…` and redacting after would
  // then expand the result to 30 chars. Redacting first and cutting after returns exactly 25
  // with no token fragment, so this case fails a truncate-first implementation.
  const { workspace: long } = fixture({}, {
    onRead: () => ({
      title: 't', url: 'https://fixture.test/x',
      text: `${'x'.repeat(15)} token=${'A'.repeat(40)}`, readyState: 'complete'
    })
  });
  const longIds = await seed(long, 1, now);
  const capped = await long.readMany({ owner }, { sessions: longIds, maxChars: 25 });
  assert.equal(capped.results[0].text.length, 25);
  assert.equal(capped.results[0].text, 'xxxxxxxxxxxxxxx token=red');
  assert.doesNotMatch(capped.results[0].text, /AAAA/);
  assert.equal(capped.results[0].truncated, true);
});

test('AC-15: a 600-char error with a token at 450-520 is cut to 500 chars without the token', async () => {
  const token = 'TOK_' + 'A'.repeat(40);
  const message = `${'x'.repeat(460)} token=${token} ${'y'.repeat(100)}`;
  const { workspace, now } = fixture({}, {
    onRead: () => Object.assign(new Error(message), { code: 'ACTION_FAILED' })
  });
  const ids = await seed(workspace, 1, now);
  const result = await workspace.readMany({ owner }, { sessions: ids });
  const error = result.results[0].error;
  assert.equal(error.length, 500);
  assert.doesNotMatch(error, /TOK_/);
  assertNoSeed(result, ['TOK_']);
});

test('AC-15: every cleanup and archive error path caps at 500 chars after redaction', async () => {
  const token = 'TOK_' + 'A'.repeat(40);
  const message = `${'x'.repeat(460)} token=${token} ${'y'.repeat(200)}`;
  const { workspace, archive, now } = fixture({}, {
    onOpen: args => (args.url.endsWith('/1')
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED' })
      : undefined),
    onRead: () => Object.assign(new Error(message), { code: 'ACTION_FAILED' }),
    onClose: () => Object.assign(new Error(message), { code: 'TAB_BUSY' }),
    onUngroup: () => Object.assign(new Error(message), { code: 'ACTION_FAILED' })
  });
  const ids = await seed(workspace, 2, now);
  const read = await workspace.readMany({ owner }, { sessions: ids });
  assert.equal(read.results[0].error.length, 500);
  const close = await workspace.closeMany({ owner }, { sessions: ids });
  assert.equal(close.results[0].error.length, 500);

  const open = await workspace.openMany('b'.repeat(32), {
    urls: ['https://fixture.test/0', 'https://fixture.test/1'], concurrency: 1, newRound: true
  }, now());
  assert.ok(open.sessions[1].error.length <= 500);
  for (const failureItem of open.cleanup.failures)
    assert.equal(failureItem.error.length, 500);

  // closeSession is the path that records autoCloseError (auto-close / round-end / cleanup);
  // an agent tab that refuses to close reaches it through endRound, and a human tab reaches
  // roundEndError through the ungroup call.
  const human = await workspace.open(owner, { url: 'https://fixture.test/h', name: 'h' }, now());
  workspace.bridgeEvent({ type: 'event', session: human.id, mode: 'human' });
  const end = await workspace.endRound(owner);
  assert.ok(end.failures.length >= 2);
  for (const failureItem of end.failures) assert.equal(failureItem.error.length, 500);
  assert.equal(archive.get(ids[1]).autoCloseError.length, 500);
  assert.equal(archive.get(human.id).roundEndError.length, 500);
  assertNoSeed({ read, close, open, end }, ['TOK_']);
  assertNoSeed({ state: archive.all() }, ['TOK_']);
});

test('AC-16: non-credential fields in a batch result are kept verbatim', async () => {
  const { workspace, now } = fixture({}, {
    onRead: () => ({
      title: 't',
      url: 'https://fixture.test/x?statusCode=200&sortKey=name&coupon_code=SAVE10&sessionCount=3&country_code=CN',
      text: 'statusCode=200 sortKey=name sessionCount=3 coupon_code=SAVE10 country_code=CN design=ok author=alice ' +
        'tokenCount=3 hasSecret=true tokenType=opaque tokenExpiry=2026-12-05T00:00:00Z secretCount=0 ' +
        'secretDetected=false cookieCount=2 authStatus=ok sessionExpiresAt=2026-12-05T00:00:00Z',
      readyState: 'complete'
    })
  });
  const ids = await seed(workspace, 1, now);
  const result = await workspace.readMany({ owner }, { sessions: ids });
  const item = result.results[0];
  assert.match(item.url, /statusCode=200/);
  assert.match(item.url, /sortKey=name/);
  assert.match(item.url, /coupon_code=SAVE10/);
  assert.match(item.url, /sessionCount=3/);
  assert.match(item.url, /country_code=CN/);
  for (const kept of ['statusCode=200', 'sortKey=name', 'sessionCount=3', 'coupon_code=SAVE10',
    'country_code=CN', 'design=ok', 'author=alice', 'tokenCount=3', 'hasSecret=true',
    'tokenType=opaque', 'tokenExpiry=2026-12-05T00:00:00Z', 'secretCount=0',
    'secretDetected=false', 'cookieCount=2', 'authStatus=ok',
    'sessionExpiresAt=2026-12-05T00:00:00Z'])
    assert.ok(item.text.includes(kept), `${kept} was over-redacted`);
});

test('AC-19: redaction changes only string values, never counts or protocol fields', async () => {
  let failing;
  const { workspace, now } = fixture({}, {
    onRead: session => session === failing ? failure(`read failed at ${leak.readUrl}`, 'ACTION_FAILED') : undefined
  });
  const ids = await seed(workspace, 3, now);
  failing = ids[1];
  const result = await workspace.readMany({ owner }, { sessions: ids });
  // The pre-redaction implementation produced exactly these fields; only the two strings differ.
  assert.deepEqual(
    Object.keys(result).sort(),
    ['concurrency', 'count', 'elapsedMs', 'errors', 'ok', 'results', 'skipped'].sort()
  );
  assert.equal(result.count, 3);
  assert.equal(result.errors, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.concurrency, 3);
  assert.deepEqual(result.results.map(item => item.ok), [true, false, true]);
  assert.deepEqual(result.results.map(item => item.index), [0, 1, 2]);
  assert.deepEqual(result.results.map(item => item.session), ids);
  assert.deepEqual(Object.keys(result.results[1]).sort(),
    ['code', 'details', 'elapsedMs', 'error', 'hasSecret', 'index', 'ok', 'session'].sort());
  // Only `error` and the opaque `details` values changed; the code and flag are the producer's.
  assert.equal(result.results[1].code, 'ACTION_FAILED');
  assert.equal(result.results[1].hasSecret, true);
});

test('AC-20: 100 KB of read body goes through the batch redact path in well under 50 ms', async () => {
  const body = `${'lorem ipsum token=TOK_PERF statusCode=200 '.repeat(2400)}`.slice(0, 100 * 1024);
  const { workspace, now } = fixture({}, {
    onRead: () => ({ title: 't', url: 'https://fixture.test/x', text: body, readyState: 'complete' })
  });
  const ids = await seed(workspace, 1, now);
  const started = performance.now();
  const result = await workspace.readMany({ owner }, { sessions: ids, maxChars: 100000 });
  const elapsed = performance.now() - started;
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[0].text.includes('TOK_PERF'), false);
  // Development target is 50 ms; the bound is looser so a shared CI runner is not flaky.
  assert.ok(elapsed < 500, `100 KB batch read took ${elapsed.toFixed(1)} ms`);
});
