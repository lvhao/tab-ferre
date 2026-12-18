import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspace, internalRaw, rawHrefsOf } from '../src/workspace.js';
import { runSteps } from '../src/batch.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

function memoryArchive() {
  const sessions = new Map();
  return {
    get(id) { return sessions.get(id); },
    all() { return [...sessions.values()]; },
    save(session) { sessions.set(session.id, session); },
    log(session, action, outcome = 'ok', details) {
      session.logs.push({ at: 1, action, outcome, ...(details ? { details } : {}) });
      this.save(session);
    },
    prune() {}
  };
}
function fakeBridge({
  navUrl, clickResult, dialogResult, downloadResult, downloadError, uploadResult, uploadError, statuses = [],
  statusFn = null, statusError = null, statusGate = null
} = {}) {
  const calls = [], snapshots = [];
  let nextDownloadId = 7;
  return {
    ws: {},
    calls,
    snapshot(nodes, extra = {}) { snapshots.push({ nodes, ...extra }); },
    async call(session, action, args = {}) {
      calls.push({ session, action, args });
      if (action === 'open') { const mode = args.keepLiveMode ?? (args.keepLive ? 'live' : 'throttled'); return { mode: 'agent', windowId: 1, keepLive: mode === 'live', keepLiveMode: mode }; }
      if (action === 'close') return { mode: 'closed' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'keep_live') { const mode = args.mode ?? (args.enabled ? 'live' : 'off'); return { keepLive: mode === 'live', keepLiveMode: mode }; }
      if (action === 'click' && args.new_tab)
        return clickResult ?? { newTabUrl: 'https://fixture.test/child', referrer: 'https://fixture.test/' };
      if (action === 'reload' || action === 'back' || action === 'forward')
        return { ok: true, url: navUrl ?? 'https://fixture.test/next' };
      if (action === 'dialog') return dialogResult ?? { dialog: null };
      if (action === 'download') {
        if (downloadError) throw downloadError;
        return downloadResult ?? { downloadId: nextDownloadId++ };
      }
      if (action === 'upload') {
        if (uploadError) throw uploadError;
        return uploadResult ?? { files: args.files.length };
      }
      if (action === 'download_status') {
        if (statusGate) await statusGate();
        if (statusError) throw statusError;
        if (statusFn) return statusFn(args);
        const next = statuses.shift();
        if (next === undefined) throw Object.assign(new Error('No fixture status'), { code: 'COMMAND_TIMEOUT' });
        return typeof next === 'function' ? next(args) : next;
      }
      if (action === 'download_cancel' || action === 'download_release') return { downloadId: args.downloadId };
      if (action === 'snapshot') return snapshots.length ? snapshots.shift() : { nodes: [] };
      // URL-bearing replies mirror the extension: raw page URLs (path and query tokens) that
      // the host must redact only on the public exit.
      if (action === 'read')
        return { title: 'Fixture', text: 'Body',
          url: 'https://fixture.test/notes/tok-path?token=tok-read#access_token=tok-hash' };
      if (action === 'get')
        return args.kind === 'url'
          ? { kind: 'url', value: 'https://fixture.test/page?token=tok-get' }
          : { kind: args.kind, value: 'value' };
      if (action === 'wait' && args.condition === 'url')
        return { ok: true, condition: 'url', value: args.value, url: 'https://fixture.test/page?token=tok-wait' };
      if (action === 'frame' || action === 'frame_main')
        return { main: true, frame: { id: 'frame-1', url: 'https://fixture.test/child?access_token=tok-frame', origin: 'https://fixture.test' } };
      if (action === 'extract') {
        const rows = args.root === 'two'
          ? [
            { index:0, href:null, missing:['href'], valid:false },
            { index:1, href:'https://fixture.test/n/2?xsec_token=redacted', missing:[], valid:true,
              ...(Array.isArray(args.raw) && { rawHrefs:{ href:'https://fixture.test/n/2?xsec_token=tok-two' } }) }
          ]
          : [{ index:0, href:'https://fixture.test/n/1?xsec_token=redacted', missing:[], valid:true,
            ...(Array.isArray(args.raw) && args.raw.includes('href') && {
              rawHrefs:{ href:'https://fixture.test/n/1?xsec_token=tok-secret' }
            }) }];
        return { ok:true, count:rows.length, truncated:false, elapsedMs:1, rows };
      }
      return { ok: true };
    }
  };
}
function fixture(env = {}, bridgeOptions = {}) {
  const { home = null, advanceTime = false, ...options } = bridgeOptions;
  const archive = memoryArchive(), bridge = fakeBridge(options);
  let current = 1000;
  const workspace = createWorkspace({
    archive, bridge, policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '2', ...env }),
    now: () => current,
    ...(home ? { home } : {}),
    ...(advanceTime ? { sleep: async ms => { current += ms; } } : {})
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

test('round names label the task, not an identifier', async () => {
  const { workspace, now, advance } = fixture();
  const fallback = await workspace.open(owner, { url: 'https://fixture.test/one', new_round: true }, now());
  assert.equal(fallback.round, '浏览 fixture.test');
  advance(11000);
  const host = await workspace.open(owner, { url: 'https://fixture.test/two', name: 'fixture.test', new_round: true }, now());
  assert.equal(host.round, '浏览 fixture.test');
  advance(11000);
  const token = await workspace.open(owner, { url: 'https://fixture.test/three', name: 'msg-12-12', new_round: true }, now());
  assert.equal(token.round, '浏览 fixture.test');
  advance(11000);
  const intent = await workspace.open(owner, { url: 'https://fixture.test/four', name: '比价三款耳机', new_round: true }, now());
  assert.equal(intent.round, '比价三款耳机');
  advance(11000);
  const english = await workspace.open(owner, { url: 'https://fixture.test/five', name: 'compare prices', new_round: true }, now());
  assert.equal(english.round, 'compare prices');
});

test('new_round supersedes the previous round and ungroups a human-held tab', async () => {
  const { workspace, bridge, now, advance } = fixture();
  const first = await workspace.open(owner, { url: 'https://fixture.test/one', name: '第一轮', new_round: true }, now());
  // The page dock switches control without the host; the extension reports the new mode.
  workspace.bridgeEvent({ type: 'event', session: first.id, mode: 'human' });
  assert.equal((await workspace.inspect({ owner }, first.id)).mode, 'human');
  advance(1);
  const second = await workspace.open(owner, { url: 'https://fixture.test/two', name: '第二轮', new_round: true }, now());
  assert.notEqual(second.roundId, first.roundId);
  assert.equal((await workspace.inspect({ owner }, first.id)).roundEnded, true);
  assert.equal((await workspace.inspect({ owner }, first.id)).mode, 'human');
  assert.ok(bridge.calls.some(call => call.session === first.id && call.action === 'ungroup'));
});

test('release closes agent tabs and leaves human tabs under user control', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  assert.deepEqual(await workspace.release(owner), { closed: 1, failed: 0 });
  assert.equal((await workspace.inspect({ owner }, opened.id)).mode, 'closed');
});

test('a child tab inherits its round and keep-live from the opener', async () => {
  const { workspace, bridge, now } = fixture();
  const parent = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  await workspace.perform({ owner }, parent.id, 'keep_live', { enabled: true });
  const clicked = await workspace.perform({ owner }, parent.id, 'click', { ref: 'ref', new_tab: true });
  assert.equal(clicked.newTab.roundId, parent.roundId);
  const child = await workspace.inspect({ owner }, clicked.newTab.id);
  assert.equal(child.keepLive, true);
  const opened = bridge.calls.find(call => call.session === clicked.newTab.id && call.action === 'open');
  assert.equal(opened.args.keepLiveMode, 'live');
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
  const info = await workspace.inspect({ owner }, opened.id);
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
  assert.equal((await workspace.inspect({ owner }, leased.id)).mode, 'closed');
  assert.equal((await workspace.inspect({ owner }, leased.id)).logs.at(-1).outcome, 'round-idle');
  assert.equal((await workspace.inspect({ owner: cliOwner }, cli.id)).mode, 'agent');
});

test('an unleased CLI round closes after its own idle window', async () => {
  const { workspace, now, advance } = fixture({
    TAB_FERRE_CLI_ROUND_IDLE_MS: '2000', TAB_FERRE_ROUND_IDLE_MS: '1000', TAB_FERRE_SESSION_IDLE_MS: '10000'
  });
  const cliOwner = 'b'.repeat(32);
  const opened = await workspace.open(cliOwner, { url: 'https://fixture.test/cli', name: 'CLI 轮次', new_round: true }, now());
  advance(2001);
  await workspace.sweep();
  const info = await workspace.inspect({ owner: cliOwner }, opened.id);
  assert.equal(info.mode, 'closed');
  assert.deepEqual([info.logs.at(-1).action, info.logs.at(-1).outcome], ['auto-close', 'round-idle']);
});

test('inspect can return only the requested sections', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  const logsOnly = workspace.inspect({ owner }, opened.id, { sections: ['logs'] });
  assert.ok(Array.isArray(logsOnly.logs));
  for (const name of ['ax', 'console', 'errors']) assert.equal(name in logsOnly, false);
  const full = workspace.inspect({ owner }, opened.id);
  assert.ok(full.ax);
});

test('snapshot deltas report added, removed and changed nodes', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([
    { ref: 'a', role: 'button', name: 'One', depth: 0 },
    { ref: 'b', role: 'text', name: 'Two', depth: 1 }
  ]);
  const first = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.ok(first.snapshotId);
  bridge.snapshot([
    { ref: 'a', role: 'button', name: 'One', depth: 0, disabled: true },
    { ref: 'c', role: 'link', name: 'Three', depth: 1 },
    { role: 'text', name: 'Hello', depth: 2 }
  ]);
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', { since: first.snapshotId });
  assert.equal(delta.delta, true);
  assert.deepEqual(delta.added.filter(node => node.ref).map(node => node.ref), ['c']);
  assert.ok(delta.added.some(node => node.role === 'text' && node.name === 'Hello'));
  assert.deepEqual(delta.removed.map(node => node.ref), ['b']);
  assert.deepEqual(delta.changed.map(node => node.ref), ['a']);
  assert.notEqual(delta.snapshotId, first.snapshotId);
  const stale = await workspace.perform({ owner }, opened.id, 'snapshot', { since: 'expired' });
  assert.equal(stale.sinceStale, true);
  assert.ok(Array.isArray(stale.nodes));
});

// Token cost: the full tree is the expensive part of a task. After an action most refs still
// hold, so a plain snapshot returns the delta; --full asks for the whole tree.
test('snapshot after an action defaults to a delta from the previous snapshot', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  const first = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.deepEqual(first.nodes.map(node => node.ref), ['a']);

  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });
  bridge.snapshot([
    { ref: 'a', role: 'button', name: 'One', depth: 0 },
    { ref: 'b', role: 'link', name: 'Two', depth: 1 }
  ]);
  const after = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(after.delta, true);
  assert.equal(after.nodes, undefined, 'a delta carries no full tree');
  assert.notEqual(after.snapshotId, first.snapshotId);
  assert.deepEqual(after.added.map(node => node.ref), ['b']);
  assert.deepEqual(after.removed, []);
  assert.deepEqual(after.changed, []);
});

test('--full returns the complete tree after an action', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });
  bridge.snapshot([
    { ref: 'a', role: 'button', name: 'One', depth: 0 },
    { ref: 'b', role: 'link', name: 'Two', depth: 1 }
  ]);
  const full = await workspace.perform({ owner }, opened.id, 'snapshot', { full: true });
  assert.equal(full.delta, undefined);
  assert.deepEqual(full.nodes.map(node => node.ref), ['a', 'b']);
});

test('the first snapshot of a session is full, and observation keeps it full', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  const first = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.deepEqual(first.nodes.map(node => node.ref), ['a'], 'no previous snapshot means full');

  await workspace.perform({ owner }, opened.id, 'read', {});
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  const afterRead = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(afterRead.delta, undefined, 'read does not change the page');
  assert.ok(Array.isArray(afterRead.nodes));

  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  const afterSnapshot = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(afterSnapshot.delta, undefined, 'a second observation stays full');
  assert.ok(Array.isArray(afterSnapshot.nodes));
});

test('an explicit since still chooses the delta base, and wins over full', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  const first = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });

  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }, { ref: 'b', role: 'link', name: 'Two', depth: 1 }]);
  const chosen = await workspace.perform({ owner }, opened.id, 'snapshot', { since: first.snapshotId });
  assert.equal(chosen.delta, true);
  assert.deepEqual(chosen.added.map(node => node.ref), ['b']);

  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }, { ref: 'b', role: 'link', name: 'Two', depth: 1 }]);
  const both = await workspace.perform({ owner }, opened.id, 'snapshot', { since: chosen.snapshotId, full: true });
  assert.equal(both.delta, true, 'an explicit since is an explicit request for the delta');
});

test('a default delta composes with compact, interactive and depth', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });
  bridge.snapshot([
    { ref: 'a', role: 'button', name: 'One', depth: 0 },
    { ref: 'b', role: 'button', name: 'Two', depth: 0 }
  ]);
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', { compact: true, interactive: true, depth: 1 });
  const last = bridge.calls.filter(call => call.action === 'snapshot').at(-1);
  assert.deepEqual(
    { compact: last.args.compact, interactive: last.args.interactive, depth: last.args.depth, since: Boolean(last.args.since) },
    { compact: true, interactive: true, depth: 1, since: false },
    'the reducing options reach the extension, and the base is still the host default'
  );
  assert.equal(delta.delta, true);
  assert.deepEqual(delta.added.map(node => node.ref), ['b'], 'the delta is computed on the reduced trees');
});

test('a default delta with no page change keeps the empty delta shape', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  const empty = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(empty.delta, true);
  assert.deepEqual(empty.added, []);
  assert.deepEqual(empty.removed, []);
  assert.deepEqual(empty.changed, []);
  assert.ok(empty.snapshotId, 'the delta is a usable base for the next one');
  assert.equal('nodes' in empty, false);
});

test('a default delta across a document change falls back to the full snapshot', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }], { document: 'document-1' });
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });
  bridge.snapshot([{ ref: 'z', role: 'link', name: 'New page', depth: 0 }], { document: 'document-2' });
  const moved = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(moved.sinceStale, true);
  assert.deepEqual(moved.nodes.map(node => node.ref), ['z'], 'a stale base returns the full tree');
});

test('a default delta keeps frame information for nodes from another frame', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([
    { ref: 'a', role: 'link', name: 'Top', depth: 0, frame: 'frame-top' },
    { ref: 'b', role: 'link', name: 'Child', depth: 0, frame: 'frame-child' }
  ], { selectedFrame: 'frame-top' });
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'b' });
  bridge.snapshot([
    { ref: 'a', role: 'link', name: 'Top', depth: 0, frame: 'frame-top' },
    { ref: 'b', role: 'link', name: 'Child', depth: 0, frame: 'frame-child', disabled: true }
  ], { selectedFrame: 'frame-top' });
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(delta.delta, true);
  assert.deepEqual(delta.changed.map(node => [node.ref, node.frame]), [['b', 'frame-child']]);
});

test('for_each matches items right after an action', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([{ ref: 'a', role: 'button', name: 'One', depth: 0 }]);
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'a' });
  bridge.snapshot([
    { ref: 'a', role: 'button', name: 'One', depth: 0 },
    { ref: 'b', role: 'button', name: 'Two', depth: 0 }
  ]);
  const call = (action, session, args) => workspace.perform({ owner }, session, action, args);
  const outcome = await runSteps(call, opened.id, [
    { action: 'for_each', args: { role: 'button', steps: [{ action: 'click' }] } }
  ]);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.results[0].result.completed, 2, 'for_each must not inherit the delta default');
});

// AC-13 / D3: every public URL exit redacts credentials, while the stored snapshot keeps the
// raw URL so `snapshot --since` still matches. A token in a path segment stays as it is: that
// is the documented boundary (docs/reference.md "Not redacted"), not an omission.
test('AC-13: public URL exits redact credentials without touching the stored snapshot', async () => {
  const { workspace, bridge, archive, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());

  const read = await workspace.perform({ owner }, opened.id, 'read', {});
  assert.equal(read.url, 'https://fixture.test/notes/tok-path?token=redacted#access_token=redacted');
  assert.match(read.url, /\/notes\/tok-path/, 'a path-segment token is out of scope and stays');
  assert.equal(read.text, 'Body');
  assert.doesNotMatch(JSON.stringify(read), /tok-read|tok-hash/);

  const got = await workspace.perform({ owner }, opened.id, 'get', { kind: 'url' });
  assert.deepEqual(got, { kind: 'url', value: 'https://fixture.test/page?token=redacted' });

  const framed = await workspace.perform({ owner }, opened.id, 'frame', {});
  assert.equal(framed.frame.url, 'https://fixture.test/child?access_token=redacted');
  assert.equal(framed.frame.origin, 'https://fixture.test');
  const main = await workspace.perform({ owner }, opened.id, 'frame_main', {});
  assert.equal(main.frame.url, 'https://fixture.test/child?access_token=redacted');

  const waited = await workspace.perform({ owner }, opened.id, 'wait', {
    condition: 'url', value: 'https://fixture.test/*'
  });
  assert.equal(waited.url, 'https://fixture.test/page?token=redacted');
  assert.equal(waited.value, 'https://fixture.test/*', 'the caller-supplied pattern is not page data');

  const rawUrl = 'https://fixture.test/page?token=A&token=B';
  bridge.snapshot([{ ref: 'a', role: 'link', name: 'One', depth: 0 }], { url: rawUrl, document: 'document-1' });
  const snap = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  assert.equal(snap.url, 'https://fixture.test/page?token=redacted&token=redacted');
  assert.doesNotMatch(JSON.stringify(snap), /token=[AB]\b/);
  assert.equal(archive.get(opened.id).ax.url, rawUrl, 'the stored snapshot keeps the raw URL');

  const inspected = workspace.inspect({ owner }, opened.id, { sections: ['ax'] });
  assert.equal(inspected.ax.url, 'https://fixture.test/page?token=redacted&token=redacted');
  assert.equal(archive.get(opened.id).ax.url, rawUrl, 'inspect returns a redacted copy, not a mutation');

  bridge.snapshot([{ ref: 'a', role: 'link', name: 'One', depth: 0 }], { url: rawUrl, document: 'document-1' });
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', { since: snap.snapshotId });
  assert.equal(delta.delta, true);
  assert.equal(delta.sinceStale, undefined, 'the stored snapshot still matches --since');
  assert.equal(delta.url, 'https://fixture.test/page?token=redacted&token=redacted');
});

// B-1: navigation actions are public URL exits too. reload/back/forward report the page URL,
// and a new-tab click reports both the target and the parent referrer. All four are redacted
// on the returned copy, while the child tab still opens with the raw target and referrer.
test('B-1: navigation URL exits redact tokens after the new-tab open', async () => {
  const shapes = [
    { name: 'query token', raw: 'https://fixture.test/next?token=NAV_TOK',
      safe: 'https://fixture.test/next?token=redacted' },
    { name: 'fragment token', raw: 'https://fixture.test/next#access_token=NAV_HASH',
      safe: 'https://fixture.test/next#access_token=redacted' },
    { name: 'duplicate pairs', raw: 'https://fixture.test/next?token=A&token=B',
      safe: 'https://fixture.test/next?token=redacted&token=redacted' },
    { name: 'plain URL', raw: 'https://fixture.test/Plain/Path?q=a&q=b#Section-2',
      safe: 'https://fixture.test/Plain/Path?q=a&q=b#Section-2' }
  ];
  for (const shape of shapes) {
    const { workspace, now } = fixture({}, { navUrl: shape.raw });
    const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
    for (const action of ['reload', 'back', 'forward']) {
      const result = await workspace.perform({ owner }, opened.id, action, {});
      assert.equal(result.url, shape.safe, `${action} must redact a ${shape.name}`);
    }
  }

  for (const shape of shapes) {
    const { workspace, bridge, archive, now } = fixture({}, {
      clickResult: { newTabUrl: shape.raw, referrer: shape.raw }
    });
    const parent = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
    const clicked = await workspace.perform({ owner }, parent.id, 'click', { ref: 'a', new_tab: true });
    assert.equal(clicked.newTabUrl, shape.safe, `newTabUrl must redact a ${shape.name}`);
    assert.equal(clicked.referrer, shape.safe, `referrer must redact a ${shape.name}`);
    assert.ok(clicked.newTab?.id, 'the child tab is still opened');
    const child = archive.get(clicked.newTab.id);
    assert.notEqual(child.mode, 'closed', 'the child session is live');
    const opening = bridge.calls.find(call => call.session === clicked.newTab.id && call.action === 'open');
    assert.equal(opening.args.url, shape.raw, 'the child opens with the raw target');
    assert.equal(opening.args.referrer, shape.raw, 'the child opens with the raw referrer');
  }
});

// NB-4: a JavaScript dialog reports the page URL that opened it. `dialog.url` is a URL exit
// and is redacted on the returned copy; `message`/`defaultPrompt` stay page text, and a status
// call with nothing open keeps the exact `{dialog: null}` shape (never a redacted placeholder).
test('NB-4: dialog.url is redacted for status, accept and dismiss, and a null dialog stays null', async () => {
  const shapes = [
    { name: 'query token', raw: 'https://fixture.test/next?token=DIALOG_TOK',
      safe: 'https://fixture.test/next?token=redacted' },
    { name: 'fragment token', raw: 'https://fixture.test/next#access_token=DIALOG_HASH',
      safe: 'https://fixture.test/next#access_token=redacted' },
    { name: 'duplicate pairs', raw: 'https://fixture.test/next?token=A&token=B',
      safe: 'https://fixture.test/next?token=redacted&token=redacted' },
    { name: 'plain URL', raw: 'https://fixture.test/Plain/Path?q=a&q=b#Section-2',
      safe: 'https://fixture.test/Plain/Path?q=a&q=b#Section-2' }
  ];
  for (const shape of shapes) {
    const dialog = { type: 'alert', message: 'Saved', defaultPrompt: '', url: shape.raw };
    const { workspace, now } = fixture({}, { dialogResult: { dialog } });
    const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
    for (const action of ['status', 'accept', 'dismiss']) {
      const result = await workspace.perform({ owner }, opened.id, 'dialog', { action });
      assert.equal(result.dialog.url, shape.safe, `dialog ${action} must redact a ${shape.name}`);
      assert.equal(result.dialog.type, 'alert');
      assert.equal(result.dialog.message, 'Saved', 'the page-derived message is not redacted');
    }
    assert.equal(dialog.url, shape.raw, 'the extension-side dialog object keeps the raw URL');
  }

  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const status = await workspace.perform({ owner }, opened.id, 'dialog', { action: 'status' });
  assert.deepEqual(status, { dialog: null }, 'no dialog is returned exactly as null');
});

test('extract keeps raw hrefs off the public result and only offers them to an internal caller', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const fields = { href:{ selector:'a', kind:'attr', attribute:'href' } };
  const publicResult = await workspace.perform({ owner }, opened.id, 'extract', { root:'section', fields });
  assert.equal('raw' in bridge.calls.at(-1).args, false, 'a public extract never asks the extension for raw URLs');
  assert.equal(publicResult.rows[0].href, 'https://fixture.test/n/1?xsec_token=redacted');
  assert.doesNotMatch(JSON.stringify(publicResult), /tok-secret|rawHrefs/);
  const internal = await workspace.perform({ owner }, opened.id, 'extract', {
    root:'section', fields, [internalRaw]: true
  });
  assert.deepEqual(bridge.calls.at(-1).args.raw, ['href'], 'an internal extract asks for raw hrefs');
  assert.equal(internal.rows[0].href, 'https://fixture.test/n/1?xsec_token=redacted');
  assert.equal(rawHrefsOf(internal)[0].href, 'https://fixture.test/n/1?xsec_token=tok-secret');
  // Raw values live only in a module-private WeakMap: nothing serializes them.
  assert.doesNotMatch(JSON.stringify(internal), /tok-secret|rawHrefs/);
  assert.doesNotMatch(JSON.stringify(structuredClone(internal)), /tok-secret/);
  assert.equal(rawHrefsOf(publicResult), undefined);
  assert.equal(Object.getOwnPropertySymbols(internal).length, 0, 'no symbol key exposes the raw values');
});

test('raw hrefs stay aligned with their rows when some rows have no URL', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const result = await workspace.perform({ owner }, opened.id, 'extract', {
    root:'two', fields:{ href:{ selector:'a', kind:'attr', attribute:'href' } }, [internalRaw]:true
  });
  const raws = rawHrefsOf(result);
  assert.equal(raws.length, 2);
  assert.equal(raws[0], null, 'a row without a URL keeps its position');
  assert.equal(raws[1].href, 'https://fixture.test/n/2?xsec_token=tok-two');
  assert.equal(result.rows[0].href, null);
  assert.equal(result.rows[1].href, 'https://fixture.test/n/2?xsec_token=redacted');
});

test('snapshot deltas keep href on added and changed nodes but not on removed ones', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([
    { ref: 'a', role: 'link', name: 'One', href: 'https://fixture.test/1' },
    { ref: 'b', role: 'link', name: 'Two', href: 'https://fixture.test/2' }
  ]);
  const first = await workspace.perform({ owner }, opened.id, 'snapshot', { include: ['href'] });
  assert.equal(first.nodes[0].href, 'https://fixture.test/1');
  bridge.snapshot([
    { ref: 'a', role: 'link', name: 'One', href: 'https://fixture.test/1b' },
    { ref: 'c', role: 'link', name: 'Three', href: 'https://fixture.test/3' }
  ]);
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', {
    include: ['href'], since: first.snapshotId
  });
  assert.equal(delta.added.find(node => node.ref === 'c').href, 'https://fixture.test/3');
  assert.equal(delta.changed.find(node => node.ref === 'a').href, 'https://fixture.test/1b');
  assert.deepEqual(delta.removed.map(node => node.ref), ['b']);
  assert.equal(delta.removed.some(node => 'href' in node), false);
  assert.equal(delta.linksTruncated, undefined);
});

test('a delta carries linksTruncated when the underlying snapshot was cut off', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([
    { ref: 'a', role: 'link', name: 'One', href: 'https://fixture.test/1' }
  ]);
  const first = await workspace.perform({ owner }, opened.id, 'snapshot', { include: ['href'] });
  bridge.snapshot([
    { ref: 'a', role: 'link', name: 'One', href: 'https://fixture.test/1' },
    { ref: 'c', role: 'link', name: 'Three', href: 'https://fixture.test/3' }
  ], { linksTruncated: true });
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', {
    include: ['href'], since: first.snapshotId
  });
  assert.equal(delta.delta, true);
  assert.equal(delta.linksTruncated, true);
});

test('inventory reconciliation closes sessions the extension no longer holds', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  workspace.bridgeEvent({ type: 'inventory', sessions: [] });
  const info = await workspace.inspect({ owner }, opened.id);
  assert.equal(info.mode, 'closed');
  assert.equal(info.closedReason, 'external');
});

test('download guard events are archived with the reason and a redacted url', async () => {
  const { workspace, archive, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  workspace.bridgeEvent({ type: 'event', session: opened.id, mode: 'agent', download: {
    action: 'blocked', origin: 'https://fixture.test',
    url: 'https://fixture.test/file.bin?token=tok-secret', reason: 'referrer'
  } });
  const blocked = archive.get(opened.id).logs.find(entry => entry.action === 'download_blocked');
  assert.equal(blocked.outcome, 'referrer');
  assert.deepEqual(blocked.details, {
    origin: 'https://fixture.test', url: 'https://fixture.test/file.bin?token=redacted'
  });
  assert.doesNotMatch(JSON.stringify(blocked), /tok-secret/);

  workspace.bridgeEvent({ type: 'event', session: opened.id, mode: 'agent', download: {
    action: 'unattributed', origin: 'https://fixture.test',
    url: 'https://fixture.test/other.bin', reason: 'unmatched_path'
  } });
  const audit = archive.get(opened.id).logs.find(entry => entry.action === 'download_unattributed');
  assert.equal(audit.outcome, 'unmatched_path');
});

test('closed and still-opening sessions do not report human control', async () => {
  const { workspace, archive, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const session = archive.get(opened.id);
  session.mode = 'opening';
  await assert.rejects(workspace.perform({ owner }, opened.id, 'snapshot', {}), error => error.code === 'DOCUMENT_LOADING');
  workspace.bridgeEvent({ type: 'inventory', sessions: [] });
  await assert.rejects(workspace.perform({ owner }, opened.id, 'snapshot', {}), error => error.code === 'NO_SUCH_TAB');
});

test('handoff is safe to repeat while a real human takeover continues to block actions', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  workspace.bridgeEvent({ type: 'event', session: opened.id, mode: 'human' });
  const count = bridge.calls.length;
  assert.deepEqual(await workspace.perform({ owner }, opened.id, 'handoff', {}), { mode: 'human' });
  assert.equal(bridge.calls.length, count);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'snapshot', {}), error => error.code === 'HUMAN_CONTROL');
  workspace.bridgeEvent({ type: 'event', session: opened.id, mode: 'agent' });
  assert.ok((await workspace.perform({ owner }, opened.id, 'snapshot', {})).snapshotId);
});

test('a human-held session can still be closed for cleanup', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  workspace.bridgeEvent({ type: 'event', session: opened.id, mode: 'human' });
  assert.deepEqual(await workspace.perform({ owner }, opened.id, 'close', {}), { mode: 'closed' });
  assert.ok(bridge.calls.some(call => call.action === 'close' && call.session === opened.id));
  assert.equal((await workspace.inspect({ owner }, opened.id)).mode, 'closed');
});

test('a debugger detach is recorded without handing the session to the person', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  workspace.bridgeEvent({
    type: 'event', session: opened.id, mode: 'agent', debugger: { detached: 'canceled_by_user' }
  });
  const session = await workspace.inspect({ owner }, opened.id);
  assert.equal(session.mode, 'agent');
  assert.ok(session.logs.some(entry => entry.action === 'debugger_detached' && entry.outcome === 'canceled_by_user'));
});

test('sessions stay inside their owner', async () => {
  const { workspace, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const other = 'c'.repeat(32);
  assert.throws(() => workspace.inspect({ owner: other }, opened.id), error => error.code === 'UNKNOWN_SESSION');
  assert.deepEqual(workspace.list({ owner: other }), []);
  assert.equal(workspace.list({ owner }).length, 1);
  await assert.rejects(workspace.perform({ owner: other }, opened.id, 'read', {}), error => error.code === 'UNKNOWN_SESSION');
});

// --- Group-locatable control field (AC-9, AC-10) ---------------------------------
test('AC-9 control maps agent, human, opening and closed and rides on every session summary', async () => {
  const { workspace, bridge, now } = fixture({ TAB_FERRE_MAX_TABS_PER_ROUND: '10' });
  const agent = await workspace.open(owner, { url: 'https://fixture.test/a', name: 'a', new_round: true }, now());
  assert.equal(agent.control, 'agent');
  const human = await workspace.open(owner, { url: 'https://fixture.test/b', name: 'b' }, now());
  workspace.bridgeEvent({ type: 'event', session: human.id, mode: 'human' });
  const closed = await workspace.open(owner, { url: 'https://fixture.test/c', name: 'c' }, now());
  await workspace.perform({ owner }, closed.id, 'close', {});
  const listed = new Map(workspace.list({ owner }).map(item => [item.id, item.control]));
  assert.equal(listed.get(agent.id), 'agent');
  assert.equal(listed.get(human.id), 'human');
  assert.equal(listed.get(closed.id), 'none');
  for (const [id, expected] of [[agent.id, 'agent'], [human.id, 'human'], [closed.id, 'none']])
    assert.equal((await workspace.inspect({ owner }, id)).control, expected);
  const clicked = await workspace.perform({ owner }, agent.id, 'click', { ref: 'ref', new_tab: true });
  assert.equal(clicked.newTab.control, 'agent');
  assert.equal((await workspace.inspect({ owner }, clicked.newTab.id)).control, 'agent');
});

test('AC-9 control is none while a session is still opening', async () => {
  const { workspace, bridge, now } = fixture();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const call = bridge.call.bind(bridge);
  bridge.call = async (...args) => {
    if (args[1] === 'open') await gate;
    return call(...args);
  };
  const pending = workspace.open(owner, { url: 'https://fixture.test/open', name: 'opening', new_round: true }, now());
  let listed = [];
  for (let attempt = 0; attempt < 20 && !listed.length; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    listed = workspace.list({ owner });
  }
  assert.equal(listed.length, 1);
  assert.equal(listed[0].mode, 'opening');
  assert.equal(listed[0].control, 'none');
  release();
  const opened = await pending;
  assert.equal(opened.control, 'agent');
  assert.equal(workspace.list({ owner })[0].control, 'agent');
});

test('AC-10 list needs_human keeps only human sessions in newest-first order', async () => {
  const { workspace, now, advance } = fixture({ TAB_FERRE_MAX_TABS_PER_ROUND: '10' });
  const other = 'd'.repeat(32);
  const agent = await workspace.open(owner, { url: 'https://fixture.test/1', name: 'agent', new_round: true }, now());
  advance(10);
  const olderHuman = await workspace.open(owner, { url: 'https://fixture.test/2', name: 'h1' }, now());
  workspace.bridgeEvent({ type: 'event', session: olderHuman.id, mode: 'human' });
  advance(10);
  const closed = await workspace.open(owner, { url: 'https://fixture.test/3', name: 'closed' }, now());
  await workspace.perform({ owner }, closed.id, 'close', {});
  advance(10);
  const newerHuman = await workspace.open(owner, { url: 'https://fixture.test/4', name: 'h2' }, now());
  workspace.bridgeEvent({ type: 'event', session: newerHuman.id, mode: 'human' });
  advance(10);
  const foreignHuman = await workspace.open(other, { url: 'https://fixture.test/5', name: 'foreign', new_round: true }, now());
  workspace.bridgeEvent({ type: 'event', session: foreignHuman.id, mode: 'human' });
  assert.deepEqual(workspace.list({ owner }).map(item => item.id), [newerHuman.id, closed.id, olderHuman.id, agent.id]);
  assert.deepEqual(workspace.list({ owner }, { needs_human: true }).map(item => item.id), [newerHuman.id, olderHuman.id]);
  assert.deepEqual(workspace.list({ owner }, { needs_human: false }).map(item => item.id), [newerHuman.id, closed.id, olderHuman.id, agent.id]);
  assert.deepEqual(workspace.list({ owner: other }, { needs_human: true }).map(item => item.id), [foreignHuman.id]);
  assert.throws(() => workspace.list({ owner }, { needs_human: 'true' }), error => error.code === 'INVALID_REQUEST');
});

// --- T7c download orchestration -------------------------------------------------
function downloadHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-download-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
function chromeFile(home, name, bytes = 'payload') {
  const dir = join(home, 'chrome');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}
const openSession = async (workspace, now, name = '下载') =>
  workspace.open(owner, { url: 'https://fixture.test/one', name, new_round: true }, now());

test('AC-F1: a download is polled, moved into the session sandbox and released', async t => {
  const home = downloadHome(t);
  const source = chromeFile(home, 'report.pdf');
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home,
    statuses: [
      { state: 'in_progress', filename: '', bytesReceived: 0, totalBytes: 7 },
      { state: 'complete', filename: source, bytesReceived: 7, totalBytes: 7, mime: 'application/pdf' }
    ]
  });
  const opened = await openSession(workspace, now);
  const result = await workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', path: 'report.pdf' });
  assert.deepEqual(result, {
    path: join(home, 'downloads', opened.id, 'report.pdf'), name: 'report.pdf', bytes: 7
  });
  assert.equal(readFileSync(result.path, 'utf8'), 'payload');
  assert.equal(existsSync(source), false, 'the Chrome source is unlinked');
  assert.deepEqual(bridge.calls.map(call => call.action),
    ['open', 'download', 'download_status', 'download_status', 'download_release']);
  assert.deepEqual(bridge.calls[1].args, { ref: 'r1', name: 'report.pdf', timeout: 30000 });
  assert.deepEqual(bridge.calls.at(-1).args, { downloadId: 7, removeFile: true });
  assert.equal(bridge.calls[2].args.maxBytes, 200 * 1024 * 1024);
  if (process.platform !== 'win32') {
    assert.equal(statSync(result.path).mode & 0o777, 0o600);
    assert.equal(statSync(join(home, 'downloads', opened.id)).mode & 0o777, 0o700);
  }
});

test('a download without path keeps the sanitized Chrome file name', async t => {
  const home = downloadHome(t);
  const source = chromeFile(home, 'Q3 report.pdf');
  const { workspace, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, statuses: [{ state: 'complete', filename: source, bytesReceived: 7, totalBytes: 7 }]
  });
  const opened = await openSession(workspace, now);
  const result = await workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' });
  assert.equal(result.name, 'Q3 report.pdf');
  assert.equal(existsSync(result.path), true);
});

test('AC-F2: path is a file name only and hostile names never dispatch', async t => {
  const home = downloadHome(t);
  const source = chromeFile(home, 'ok.bin');
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, statuses: [{ state: 'complete', filename: source, bytesReceived: 2, totalBytes: 2 }]
  });
  const opened = await openSession(workspace, now);
  for (const path of ['../x', '/tmp/x', 'a/b', 'CON', 'x.', 'x ']) {
    await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', path }), error => {
      assert.equal(error.code, 'PATH_DENIED', path);
      assert.equal(error.status, 403, path);
      return true;
    });
  }
  assert.equal(bridge.calls.filter(call => call.action === 'download').length, 0);
  const result = await workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', path: 'a..b' });
  assert.equal(result.name, 'a..b', 'a double dot inside a name is not a path segment');
});

test('AC-F3: a second download with the same name gets a sibling suffix', async t => {
  const home = downloadHome(t);
  const first = chromeFile(home, 'first.pdf', 'first bytes');
  const second = chromeFile(home, 'second.pdf', 'second bytes');
  const { workspace, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, statuses: [
      { state: 'complete', filename: first, bytesReceived: 11, totalBytes: 11 },
      { state: 'complete', filename: second, bytesReceived: 12, totalBytes: 12 }
    ]
  });
  const opened = await openSession(workspace, now);
  const one = await workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', path: 'report.pdf' });
  const two = await workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', path: 'report.pdf' });
  assert.equal(one.name, 'report.pdf');
  assert.equal(two.name, 'report-1.pdf');
  assert.equal(readFileSync(one.path, 'utf8'), 'first bytes', 'the first file is untouched');
  assert.equal(readFileSync(two.path, 'utf8'), 'second bytes');
});

test('AC-F4: a download above the byte limit is cancelled and never lands', async t => {
  const home = downloadHome(t);
  const { workspace, bridge, now } = fixture(
    { TAB_FERRE_FILES: '1', TAB_FERRE_DOWNLOAD_BYTES: '100' },
    { home, statuses: [{ state: 'in_progress', filename: 'big.bin', bytesReceived: 101, totalBytes: 200 }] }
  );
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'FILE_TOO_LARGE');
    assert.equal(error.status, 413);
    return true;
  });
  assert.ok(bridge.calls.some(call => call.action === 'download_cancel'));
  assert.equal(existsSync(join(home, 'downloads', opened.id)), false);
});

test('AC-F5: timeout cancels the download, reports DOWNLOAD_TIMEOUT and leaves the session usable', async t => {
  const home = downloadHome(t);
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, advanceTime: true,
    statusFn: () => ({ state: 'in_progress', filename: 'slow.bin', bytesReceived: 1, totalBytes: 10 })
  });
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', timeout: 1000 }), error => {
    assert.equal(error.code, 'DOWNLOAD_TIMEOUT');
    assert.equal(error.status, 409);
    return true;
  });
  assert.ok(bridge.calls.some(call => call.action === 'download_cancel'));
  assert.equal((await workspace.perform({ owner }, opened.id, 'read', {})).title, 'Fixture');
});

test('AC-F16: a paused save prompt is reported as HUMAN_CONTROL after ten seconds', async t => {
  const home = downloadHome(t);
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, advanceTime: true,
    statusFn: () => ({ state: 'in_progress', filename: '', bytesReceived: 0, totalBytes: 0 })
  });
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'HUMAN_CONTROL');
    assert.equal(error.status, 409);
    return true;
  });
  assert.ok(bridge.calls.some(call => call.action === 'download_cancel'));
});

test('AC-F6: an interrupted download reports DOWNLOAD_FAILED with the Chrome error', async t => {
  const home = downloadHome(t);
  const source = chromeFile(home, 'broken.bin');
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, statuses: [{ state: 'interrupted', error: 'NETWORK_FAILED', filename: source }]
  });
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'DOWNLOAD_FAILED');
    assert.equal(error.status, 502);
    assert.deepEqual(error.details, { chromeError: 'NETWORK_FAILED' });
    return true;
  });
  assert.ok(bridge.calls.some(call => call.action === 'download_cancel'));
  assert.equal(existsSync(join(home, 'downloads', opened.id)), false);
});

test('a lost status poll is not retried and reports OUTCOME_UNKNOWN', async t => {
  const home = downloadHome(t);
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, statusError: Object.assign(new Error('status timed out'), { code: 'COMMAND_TIMEOUT' })
  });
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN');
    assert.equal(error.status, 504);
    return true;
  });
  assert.equal(bridge.calls.filter(call => call.action === 'download_status').length, 1);
  assert.ok(bridge.calls.some(call => call.action === 'download_cancel'));
});

test('a completed download whose Chrome file disappeared returns FILE_NOT_FOUND', async t => {
  const home = downloadHome(t);
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, {
    home, statuses: [{
      state: 'complete', filename: join(home, 'missing.bin'), bytesReceived: 3, totalBytes: 3
    }]
  });
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'FILE_NOT_FOUND');
    assert.equal(error.status, 404);
    return true;
  });
  assert.ok(bridge.calls.some(call => call.action === 'download_cancel'));
});

test('AC-F9: a second download on the same session is TAB_BUSY, two sessions run in parallel', async t => {
  const home = downloadHome(t);
  const one = chromeFile(home, 'one.bin', 'one');
  const two = chromeFile(home, 'two.bin', 'two');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let gated = false;
  const { workspace, now } = fixture({ TAB_FERRE_FILES: '1', TAB_FERRE_MAX_TABS_PER_ROUND: '3' }, {
    home,
    statusGate: async () => { if (!gated) { gated = true; await gate; } },
    statusFn: args => ({
      state: 'complete', bytesReceived: 3, totalBytes: 3,
      filename: args.downloadId === 7 ? one : two
    })
  });
  const first = await openSession(workspace, now, '并发一');
  const second = await workspace.open(owner, { url: 'https://fixture.test/two', name: '并发二', new_round: true }, now());
  const pending = workspace.perform({ owner }, first.id, 'download', { ref: 'r1' });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(workspace.perform({ owner }, first.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'TAB_BUSY');
    return true;
  });
  release();
  const [a, b] = await Promise.all([
    pending,
    workspace.perform({ owner }, second.id, 'download', { ref: 'r1' })
  ]);
  assert.equal(readFileSync(a.path, 'utf8'), 'one');
  assert.equal(readFileSync(b.path, 'utf8'), 'two');
  assert.notEqual(a.path, b.path, 'each session keeps its own directory');
});

test('download is UNAVAILABLE by default and older extensions get a reload hint', async t => {
  const home = downloadHome(t);
  const off = fixture({}, { home });
  const opened = await openSession(off.workspace, off.now);
  await assert.rejects(off.workspace.perform({ owner }, opened.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'UNAVAILABLE');
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(off.bridge.calls.filter(call => call.action === 'download').length, 0);

  const old = fixture({ TAB_FERRE_FILES: '1' }, {
    home, downloadError: Object.assign(new Error('Unknown action'), { code: 'UNKNOWN_ACTION', status: 409 })
  });
  const live = await openSession(old.workspace, old.now);
  await assert.rejects(old.workspace.perform({ owner }, live.id, 'download', { ref: 'r1' }), error => {
    assert.equal(error.code, 'UNAVAILABLE');
    assert.equal(error.status, 503);
    assert.match(error.message, /reload/i);
    return true;
  });
});

test('download timeout bounds are rejected before dispatch', async t => {
  const home = downloadHome(t);
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1' }, { home });
  const opened = await openSession(workspace, now);
  for (const timeout of [999, 120001]) {
    await assert.rejects(workspace.perform({ owner }, opened.id, 'download', { ref: 'r1', timeout }), error => {
      assert.equal(error.code, 'INVALID_REQUEST');
      return true;
    });
  }
  assert.equal(bridge.calls.filter(call => call.action === 'download').length, 0);
});

test('closing a session removes an empty download directory but keeps files', async t => {
  const home = downloadHome(t);
  const { workspace, now } = fixture({ TAB_FERRE_FILES: '1' }, { home });
  const empty = await openSession(workspace, now);
  const emptyDir = join(home, 'downloads', empty.id);
  mkdirSync(emptyDir, { recursive: true });
  await workspace.perform({ owner }, empty.id, 'close', {});
  assert.equal(existsSync(emptyDir), false);

  const kept = await openSession(workspace, now);
  const keptDir = join(home, 'downloads', kept.id);
  mkdirSync(keptDir, { recursive: true });
  writeFileSync(join(keptDir, 'mine.txt'), 'user data');
  await workspace.perform({ owner }, kept.id, 'close', {});
  assert.equal(existsSync(join(keptDir, 'mine.txt')), true, 'a non-empty directory is user data');
});

// High-risk targets (pay, delete, publish, submit) are gated: the first click-like call
// returns confirmation_required with a token and dispatches nothing; the retry with the token
// executes once. Normal controls and non-actionable text never hit the gate.
test('high-risk clicks require confirmation before dispatching', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([
    { ref: 'pay', role: 'button', name: '立即支付', depth: 0 },
    { ref: 'del', role: 'button', name: '删除', depth: 0 },
    { ref: 'pub', role: 'button', name: '发布笔记', depth: 0 },
    { ref: 'submit', role: 'button', name: '提交订单', depth: 0 },
    { ref: 'search', role: 'button', name: '搜索', depth: 0 },
    { ref: 'cancel', role: 'link', name: '取消', depth: 0 },
    { ref: 'text', role: 'text', name: '删除', depth: 0 }
  ]);
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  for (const [action, ref] of [['click', 'pay'], ['tap', 'del'], ['dblclick', 'pub'], ['click', 'submit']]) {
    const before = bridge.calls.length;
    const gate = await workspace.perform({ owner }, opened.id, action, { ref });
    assert.equal(gate.status, 'confirmation_required');
    assert.equal(gate.code, 'NEEDS_CONFIRMATION');
    assert.equal(gate.action, action);
    assert.equal(gate.ref, ref);
    assert.ok(gate.confirmationToken);
    assert.equal(bridge.calls.length, before, `no ${action} dispatched before confirmation`);
    const done = await workspace.perform({ owner }, opened.id, action, { ref, confirmToken: gate.confirmationToken });
    assert.equal(done.ok, true);
    const call = bridge.calls.at(-1);
    assert.equal(call.action, action);
    assert.equal(call.args.ref, ref);
    assert.equal('confirmToken' in call.args, false, 'the token is not forwarded to the page');
  }
  const before = bridge.calls.length;
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'search' });
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'cancel' });
  await workspace.perform({ owner }, opened.id, 'click', { ref: 'text' });
  assert.equal(bridge.calls.length, before + 3, 'ordinary clicks and non-actionable text are not gated');
});

test('high-risk wording covers documented top-up, cancellation and case variants', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const names = ['Top up', 'Top-up', 'Cancel account', 'Cancel-account', 'DeleteAccount', 'delete_account'];
  bridge.snapshot(names.map((name, index) => ({ ref: `r${index}`, role: 'button', name, depth: 0 })));
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  for (const [index, name] of names.entries()) {
    const ref = `r${index}`;
    const gate = await workspace.perform({ owner }, opened.id, 'click', { ref });
    assert.equal(gate.status, 'confirmation_required', `${name} must be gated`);
    assert.equal(gate.target, name);
    const done = await workspace.perform({ owner }, opened.id, 'click', { ref, confirmToken: gate.confirmationToken });
    assert.equal(done.ok, true);
  }
});

test('confirmation tokens are single use, bound to the target and expire', async () => {
  const { workspace, bridge, now, advance } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  bridge.snapshot([
    { ref: 'pay', role: 'button', name: '立即支付', depth: 0 },
    { ref: 'del', role: 'button', name: '删除', depth: 0 }
  ]);
  await workspace.perform({ owner }, opened.id, 'snapshot', {});
  const gate = await workspace.perform({ owner }, opened.id, 'click', { ref: 'pay' });
  const wrong = await workspace.perform({ owner }, opened.id, 'click', { ref: 'del', confirmToken: gate.confirmationToken });
  assert.equal(wrong.status, 'confirmation_required');
  assert.notEqual(wrong.confirmationToken, gate.confirmationToken);
  advance(90_001);
  const expired = await workspace.perform({ owner }, opened.id, 'click', { ref: 'pay', confirmToken: gate.confirmationToken });
  assert.equal(expired.status, 'confirmation_required');
  assert.equal(bridge.calls.filter(call => call.action === 'click').length, 0);
  const done = await workspace.perform({ owner }, opened.id, 'click', { ref: 'pay', confirmToken: expired.confirmationToken });
  assert.equal(done.ok, true);
  const replay = await workspace.perform({ owner }, opened.id, 'click', { ref: 'pay', confirmToken: expired.confirmationToken });
  assert.equal(replay.status, 'confirmation_required');
  assert.equal(bridge.calls.filter(call => call.action === 'click').length, 1);
});

test('find with action click is gated on high-risk locators too', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const before = bridge.calls.length;
  const gate = await workspace.perform({ owner }, opened.id, 'find', {
    by: 'role', value: 'button', name: '立即支付', action: 'click'
  });
  assert.equal(gate.status, 'confirmation_required');
  assert.equal(gate.target, '立即支付');
  assert.equal(bridge.calls.length, before, 'find click does not dispatch before confirmation');
  const done = await workspace.perform({ owner }, opened.id, 'find', {
    by: 'role', value: 'button', name: '立即支付', action: 'click', confirmToken: gate.confirmationToken
  });
  assert.equal(done.ok, true);
  assert.equal(bridge.calls.at(-1).action, 'find');
  assert.equal('confirmToken' in bridge.calls.at(-1).args, false);
  const normal = await workspace.perform({ owner }, opened.id, 'find', {
    by: 'role', value: 'button', name: '搜索', action: 'click'
  });
  assert.equal(normal.ok, true);
  assert.equal(bridge.calls.at(-1).action, 'find');
});

test('find with a high-risk locator value is gated even without a name', async () => {
  const { workspace, bridge, now } = fixture();
  const opened = await workspace.open(owner, { url: 'https://fixture.test/one', name: '轮次', new_round: true }, now());
  const gate = await workspace.perform({ owner }, opened.id, 'find', {
    by: 'text', value: '立即支付', action: 'click'
  });
  assert.equal(gate.status, 'confirmation_required');
  assert.equal(gate.target, '立即支付');
  const done = await workspace.perform({ owner }, opened.id, 'find', {
    by: 'text', value: '立即支付', action: 'click', confirmToken: gate.confirmationToken
  });
  assert.equal(done.ok, true);
  assert.equal(bridge.calls.at(-1).args.value, '立即支付');
});

// --- T4 upload orchestration ---------------------------------------------------
function uploadHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-upload-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'uploads');
  mkdirSync(dir, { recursive: true });
  return { home, dir };
}
function uploadFile(dir, name, bytes = 'payload') {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

test('AC-U1: upload stays unavailable until the file gate and the upload directory are set', async t => {
  const { home, dir } = uploadHome(t);
  const source = uploadFile(dir, 'cv.pdf');
  const closed = fixture({}, { home });
  const session = await openSession(closed.workspace, closed.now);
  await assert.rejects(
    closed.workspace.perform({ owner }, session.id, 'upload', { ref: 'r1', files: [source] }),
    error => error.code === 'UNAVAILABLE' && error.status === 503);
  assert.equal(closed.bridge.calls.filter(call => call.action === 'upload').length, 0);

  const noDir = fixture({ TAB_FERRE_FILES: '1' }, { home });
  const second = await openSession(noDir.workspace, noDir.now);
  await assert.rejects(
    noDir.workspace.perform({ owner }, second.id, 'upload', { ref: 'r1', files: [source] }),
    error => error.code === 'UNAVAILABLE' && error.status === 503);
  assert.equal(noDir.bridge.calls.filter(call => call.action === 'upload').length, 0);

  // The directory alone is not the gate: without TAB_FERRE_FILES=1 the upload stays off and
  // never reaches the extension, even though the path would pass the directory check.
  const noGate = fixture({ TAB_FERRE_UPLOAD_DIR: dir }, { home });
  const third = await openSession(noGate.workspace, noGate.now);
  await assert.rejects(
    noGate.workspace.perform({ owner }, third.id, 'upload', { ref: 'r1', files: [source] }),
    error => error.code === 'UNAVAILABLE' && error.status === 503);
  assert.equal(noGate.bridge.calls.filter(call => call.action === 'upload').length, 0);
});

test('AC-U2: an upload sends the resolved absolute paths and reports files and bytes', async t => {
  const { home, dir } = uploadHome(t);
  const first = uploadFile(dir, 'cv.pdf', 'resume');
  const nested = join(dir, 'nested');
  mkdirSync(nested);
  const second = uploadFile(nested, 'photo.png', 'png!');
  const { workspace, bridge, archive, now } = fixture({ TAB_FERRE_FILES: '1', TAB_FERRE_UPLOAD_DIR: dir }, { home });
  const opened = await openSession(workspace, now);
  const result = await workspace.perform({ owner }, opened.id, 'upload',
    { ref: 'r1', files: [first, 'nested/photo.png'] });
  assert.deepEqual(result, { files: 2, bytes: 10 });
  const call = bridge.calls.find(item => item.action === 'upload');
  assert.deepEqual(call.args, { ref: 'r1', files: [realpathSync(first), realpathSync(second)] });

  // AC-U8: one audit record carries the target, counts and code, never a path or content.
  const logs = archive.get(opened.id).logs.filter(entry => entry.action === 'upload');
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].details, { target: 'r1', files: 2, bytes: 10, code: 'ok' });
  assert.equal(JSON.stringify(logs[0]).includes(dir), false);
  assert.equal(JSON.stringify(logs[0]).includes('resume'), false);
});

test('AC-U5/U6/U7: a rejected upload never reaches the extension and logs its code', async t => {
  const { home, dir } = uploadHome(t);
  const source = uploadFile(dir, 'cv.pdf');
  const outside = join(home, 'outside.txt');
  writeFileSync(outside, 'outside');
  const { workspace, bridge, archive, now } = fixture({ TAB_FERRE_FILES: '1', TAB_FERRE_UPLOAD_DIR: dir }, { home });
  const opened = await openSession(workspace, now);
  const attempt = async (args, code, status) => {
    await assert.rejects(workspace.perform({ owner }, opened.id, 'upload', args),
      error => error.code === code && error.status === status);
    assert.equal(bridge.calls.filter(call => call.action === 'upload').length, 0);
  };
  await attempt({ ref: 'r1', files: ['../outside.txt'] }, 'FILE_PATH_DENIED', 403);
  await attempt({ ref: 'r1', files: [outside] }, 'FILE_PATH_DENIED', 403);
  await attempt({ ref: 'r1', files: [join(dir, 'missing.pdf')] }, 'FILE_NOT_FOUND', 404);

  const big = join(dir, 'big.bin');
  writeFileSync(big, '');
  truncateSync(big, 50 * 1024 * 1024 + 1);
  await attempt({ ref: 'r1', files: [big] }, 'FILE_TOO_LARGE', 413);

  const many = [];
  for (let index = 0; index < 11; index++) many.push(uploadFile(dir, `many-${index}.txt`, 'x'));
  await attempt({ ref: 'r1', files: many }, 'FILE_TOO_LARGE', 413);

  const logs = archive.get(opened.id).logs.filter(entry => entry.action === 'upload');
  assert.equal(logs.length, 5);
  assert.ok(logs.every(entry => entry.outcome === 'failed' && typeof entry.details.code === 'string'));
  assert.equal(JSON.stringify(logs).includes(dir), false);
  assert.ok(source);
});

test('AC-U3/U4: a selector target is passed through for a hidden or multiple input', async t => {
  const { home, dir } = uploadHome(t);
  const files = [uploadFile(dir, 'a.txt', 'a'), uploadFile(dir, 'b.txt', 'b'), uploadFile(dir, 'c.txt', 'c')];
  const { workspace, bridge, now } = fixture({ TAB_FERRE_FILES: '1', TAB_FERRE_UPLOAD_DIR: dir }, { home });
  const opened = await openSession(workspace, now);
  const result = await workspace.perform({ owner }, opened.id, 'upload',
    { selector: 'input[type=file]', files });
  assert.deepEqual(result, { files: 3, bytes: 3 });
  assert.deepEqual(bridge.calls.find(item => item.action === 'upload').args,
    { selector: 'input[type=file]', files: files.map(file => realpathSync(file)) });
});

test('an extension without the upload action reports how to update it', async t => {
  const { home, dir } = uploadHome(t);
  const source = uploadFile(dir, 'cv.pdf');
  const unknown = Object.assign(new Error('Unknown action'), { code: 'UNKNOWN_ACTION' });
  const { workspace, now } = fixture({ TAB_FERRE_FILES: '1', TAB_FERRE_UPLOAD_DIR: dir }, { home, uploadError: unknown });
  const opened = await openSession(workspace, now);
  await assert.rejects(workspace.perform({ owner }, opened.id, 'upload', { ref: 'r1', files: [source] }),
    error => error.code === 'UNAVAILABLE' && error.status === 503 &&
      /updated TabFerre extension/.test(error.message));
});
