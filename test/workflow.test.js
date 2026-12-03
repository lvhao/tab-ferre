import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSafety } from '../src/safety.js';
import {
  createWorkflow, normalizeWorkflow, createRunStore, runRetentionMs, defaultBudgetMs
} from '../src/workflow.js';
import { toolList } from '../src/mcp.js';
import { createRpc } from '../src/rpc.js';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const cli = fileURLToPath(new URL('../bin/tab-ferre.js', import.meta.url));
const owner = 'a'.repeat(32);
const url = (path, token) => `https://fixture.test${path}${token ? `?xsec_token=${token}` : ''}`;
const fields = {
  title: { selector: 'a.title', kind: 'text', maxChars: 300 },
  href: { selector: 'a.title', kind: 'attr', attribute: 'href' },
  author: { selector: '.author', kind: 'text' }
};
const feedSteps = root => [
  { type: 'open', url: url('/explore'), as: 'feed', name: 'fixture-feed' },
  { type: 'extract', session: '$feed', root, limit: 50, fields, as: 'cards' },
  { type: 'assert', from: '$cards', atLeast: 50 }
];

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

// A fixture bridge driven by an in-memory fake page: `extract` returns synthetic rows with
// both a redacted href and a private raw href (the same contract as the extension), `read`
// returns a long body that the digest must reduce to a snippet, and `scroll` advances the
// virtual page. Optional hooks inject CHALLENGE or slow navigation waits.
function fakeBridge({ onOpen, onRead, onExtract, onClose, rowHref, readText, slowOpen, slowOpenMs = 3000 } = {}) {
  const calls = [], pages = new Map();
  return {
    ws: {}, calls, pages,
    async call(id, action, args = {}, options = {}) {
      calls.push({ id, action, args });
      if (action === 'open') {
        const openFailure = onOpen?.(args, id);
        if (openFailure) throw openFailure;
        if (slowOpen?.(args.url)) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, slowOpenMs);
            options.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(Object.assign(new Error('aborted in flight'), { code: 'OUTCOME_UNKNOWN' }));
            }, { once: true });
          });
        }
        pages.set(id, { url: args.url, scrolls: 0, rows: [] });
        return { mode: 'agent', windowId: 1 };
      }
      if (action === 'extract') {
        const page = pages.get(id);
        const extractFailure = onExtract?.(id, args, page);
        if (extractFailure) throw extractFailure;
        const rows = Array.from({ length: args.limit || 50 }, (_, index) => {
          const n = index + 1 + page.scrolls * 50;
          return {
            index, title: `Note ${n}`,
            href: rowHref ? rowHref(n) : url(`/note/${n}?xsec_token=redacted`),
            author: `Author ${n}`, missing: [], valid: true,
            rawHrefs: { href: rowHref ? rowHref(n) : url(`/note/${n}`, `tok-${n}`) }
          };
        });
        return { ok: true, count: rows.length, rows, elapsedMs: 5, truncated: false };
      }
      if (action === 'scroll') { pages.get(id).scrolls++; return { ok: true }; }
      if (action === 'read') {
        const readFailure = onRead?.(id, args);
        if (readFailure) throw readFailure;
        return {
          title: `Detail ${id.slice(0, 6)}`, url: url(`/detail/${id.slice(0, 6)}`, 'secret-123'),
          text: readText ?? 'A'.repeat(5000), readyState: 'complete', truncated: true
        };
      }
      if (action === 'close') {
        if (onClose) {
          const value = await onClose(id);
          if (value instanceof Error) throw value;
          return value || { mode: 'closed' };
        }
        return { mode: 'closed' };
      }
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      return { ok: true };
    }
  };
}

function fixture(context, { bridgeOptions = {}, env = {}, signal = null, onSleep, virtualPause = false, cleanupMs } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-workflow-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let current = 1_000_000;
  const archive = memoryArchive(), bridge = fakeBridge(bridgeOptions);
  const safety = createSafety({
    stateDir, now: () => current,
    sleep: async (ms, options) => {
      if (options?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      onSleep?.(ms, options);
      current += ms;
    }
  });
  const workspace = createWorkspace({
    archive, bridge, safety, now: () => current,
    sleep: async () => {}, policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10', ...env })
  });
  // The test's virtual clock can only be advanced by safety sleeps; workflow `pause` steps use
  // real timers with signal support. No test sleeps for wall-clock time.
  const workflow = createWorkflow({
    workspace, safety, stateDir, now: () => current, signal, ownerForRun: () => owner, cleanupMs,
    sleep: async (ms, options) => {
      if (options?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (virtualPause) { current += ms; return; }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 0);
        options?.signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
    }
  });
  return {
    archive, bridge, workflow, safety, workspace, stateDir,
    now: () => current, advance: ms => { current += ms; }
  };
}

const run = (f, definition) => f.workflow.run({ name: 'fixture', budgetMs: 120000, safety: { profile: 'fast', allowFast: true }, ...definition });
const settle = async (f, runId) => {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const state = f.workflow.status(runId);
    if (state.state !== 'running' && state.state !== 'cancelling') return state;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`workflow ${runId} did not settle`);
};

test('normalizeWorkflow rejects illegal types, variables, oversized steps and fields', () => {
  const base = { name: 'fixture', steps: feedSteps('section.card') };
  assert.doesNotMatch(normalizeWorkflow(base).steps[0].type, /open_batch/);
  assert.equal(normalizeWorkflow(base).budgetMs, defaultBudgetMs);
  assert.ok(defaultBudgetMs >= 90_000);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [{ type: 'eval', expr: '1+1' }] }), /unsupported type/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [{ type: 'pause', ms: 10001 }] }), /bounded to 10000/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [{ type: 'scroll', session: '$missing', dy: 100 }] }), /unknown variable/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'extract', session: '$feed', root: '.x', fields: { constructor: { selector: 'a', kind: 'text' } } }
  ] }), /invalid field name/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: Array.from({ length: 33 }, () => ({ type: 'pause', ms: 1 })) }), /1-32/);
  assert.throws(() => normalizeWorkflow({ ...base, budgetMs: 120001 }), /budgetMs must be/);
  assert.throws(() => normalizeWorkflow({ ...base, safety: { profile: 'fast' } }), /allowFast/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [{ type: 'open_batch', urls: ['https://fixture.test/1'], batchSize: 11 }] }), /batchSize/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [{ type: 'open', url: 'javascript:alert(1)' }] }), /HTTP/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [...Array.from({ length: 6 }, () => ({ type: 'open_batch', urls: ['https://fixture.test/1'], batchSize: 1 }))] }), /detail navigations/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [
    { type: 'open', url: url('/a') }, { type: 'open', url: 'https://other.test/b' }
  ] }), /share one origin/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [
    { type: 'open', url: url('/a') },
    { type: 'open_batch', urls: ['https://other.test/1'], batchSize: 1 }
  ] }), /share one origin/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [
    { type: 'open', url: url('/a') }, { type: 'open', url: url('/b') },
    ...Array.from({ length: 6 }, () => ({ type: 'open_batch', urls: ['https://fixture.test/1'], batchSize: 1 }))
  ] }), /navigations are allowed/);
});

test('R1 fixture: one workflow call collects 50 cards, records phases and never opens a detail tab', async context => {
  const f = fixture(context);
  const digest = await run(f, { steps: feedSteps('section.card') });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.partial, false);
  assert.equal(digest.counts.extracted, 50);
  assert.equal(digest.counts.opened, 1);
  assert.equal(digest.navigations, 1);
  assert.equal(digest.phases.length, 3);
  assert.ok(digest.phases.every(phase => Number.isFinite(phase.durationMs)));
  assert.ok(digest.phases.every(phase => typeof phase.count === 'number' &&
    typeof phase.navigations === 'number' && Array.isArray(phase.errors)));
  assert.equal(digest.cards.length, 50);
  assert.equal(digest.reads.length, 0);
  assert.ok(digest.budget.maxNavigations >= 51);
  assert.equal(digest.detailNavigations, 0);
  assert.ok(digest.phases.every(phase => /^\d{4}-\d{2}-\d{2}T/.test(phase.startedAt)));
  assert.ok(digest.phases.every(phase => Number.isInteger(phase.concurrency) && phase.concurrency >= 1));
  assert.ok(digest.phases.every(phase => phase.concurrency === 1));
  assert.ok(digest.phases.find(phase => phase.name === 'cards').count === 50);
  assert.equal(f.bridge.calls.filter(call => call.action === 'read').length, 0);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
  assert.ok(digest.artifact && readFileSync(digest.artifact, 'utf8').includes('"cards"'));
});

test('G fixture: one call extracts 50 links, reads and closes seven batches of nine', async context => {
  const f = fixture(context);
  const definition = { name: 'g-fixture', safety: { profile: 'fast', allowFast: true }, steps: [
    ...feedSteps('section.card'),
    { type: 'open_batch', from: '$cards', field: 'href', batchSize: 9, referrer: url('/explore'), read: { maxChars: 1200 }, as: 'reads' }
  ] };
  const digest = await f.workflow.run(definition);
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.counts.extracted, 50);
  assert.equal(digest.counts.opened, 51);
  assert.equal(digest.counts.read, 50);
  assert.equal(digest.counts.closed, 51);
  assert.equal(digest.navigations, 51);
  assert.equal(f.safety.status(owner).navigationsLastMinute, 51);
  assert.equal(digest.peakTabs, 10);
  assert.equal(digest.partial, false);
  assert.equal(digest.budgetMs, defaultBudgetMs);
  assert.ok(digest.elapsedMs > 0 && digest.elapsedMs < defaultBudgetMs,
    `G virtual elapsed ${digest.elapsedMs}ms must stay inside the default budget`);
  assert.equal(digest.phases.reduce((total, phase) => total + phase.navigations, 0), 51);
  assert.ok(digest.phases.every(phase => typeof phase.count === 'number' && Array.isArray(phase.errors)));
  assert.equal(digest.detailNavigations, 50);
  assert.equal(digest.phases.find(phase => phase.type === 'open_batch').concurrency, 9);
  assert.ok(digest.phases.every(phase => /^\d{4}-\d{2}-\d{2}T/.test(phase.startedAt)));
  assert.ok(digest.phases.every(phase => Number.isInteger(phase.concurrency) && phase.concurrency >= 1));
  assert.equal(digest.cards.length, 50);
  assert.equal(digest.reads.length, 50);
  assert.ok(digest.reads.every(item => item.snippet.length <= 1201));
  assert.equal(f.bridge.calls.filter(call => call.action === 'close').length, 51);
  const artifact = JSON.parse(readFileSync(digest.artifact, 'utf8'));
  assert.equal(artifact.steps.length, 4);
  assert.ok(!JSON.stringify(digest).includes('tok-'));
  assert.ok(!JSON.stringify(artifact).includes('tok-'));
  assert.ok(!JSON.stringify(artifact).includes('secret-123'));
  assert.equal(artifact.steps.find(step => step.name === 'reads').durationMs >= 0, true);
});

test('P2: default batchSize shrinks to the round slots a feed leaves free', async context => {
  const f = fixture(context);
  const urls = Array.from({ length: 10 }, (_, index) => url(`/detail/${index}`));
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    // No batchSize: the default is one full batch, but the feed already holds one of the ten
    // slots, so the batch is lowered to nine instead of failing the whole step on quota.
    { type: 'open_batch', urls, referrer: url('/explore'), read: { maxChars: 1200 } }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.counts.opened, 11);
  assert.equal(digest.counts.read, 10);
  assert.equal(digest.counts.closed, 11);
  assert.equal(digest.navigations, 11);
  assert.equal(digest.detailNavigations, 10);
  assert.equal(digest.peakTabs, 10);
  assert.equal(digest.phases.find(phase => phase.type === 'open_batch').concurrency, 9);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P2: an open_batch that no longer fits ends as a quota partial, not a fatal step', async context => {
  const f = fixture(context);
  const urls = Array.from({ length: 10 }, (_, index) => url(`/note/${index}`));
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    // Without read, nine details fill the round; the tenth has nowhere to go. It is reported
    // as QUOTA_EXCEEDED instead of aborting the step before anything opens.
    { type: 'open_batch', urls, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'QUOTA_EXCEEDED');
  assert.equal(digest.counts.opened, 10);
  assert.equal(digest.counts.closed, 10);
  assert.ok(digest.errors.some(item => item.code === 'QUOTA_EXCEEDED'));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P2: the safe profile budget shrinks a default open_batch after a feed', async context => {
  const f = fixture(context);
  const urls = Array.from({ length: 10 }, (_, index) => url(`/note/${index}`));
  const digest = await run(f, { safety: { profile: 'safe' }, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    // safe allows four active tabs. Without batchSize the open_batch must request only the
    // three slots the feed leaves, not a nine-tab batch that open_many's profile pre-check
    // rejects as a whole. The seven that no longer fit are a quota partial.
    { type: 'open_batch', urls, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'QUOTA_EXCEEDED');
  assert.equal(digest.counts.opened, 4); // feed + three details
  assert.equal(digest.counts.closed, 4);
  const batch = digest.phases.find(phase => phase.type === 'open_batch');
  assert.equal(batch.opened, 3);
  assert.equal(batch.concurrency, 3);
  assert.ok(digest.errors.some(item => item.code === 'QUOTA_EXCEEDED'));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P2: the balanced profile budget shrinks a default open_batch after a feed', async context => {
  const f = fixture(context);
  const urls = Array.from({ length: 10 }, (_, index) => url(`/note/${index}`));
  const digest = await run(f, { safety: { profile: 'balanced' }, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'QUOTA_EXCEEDED');
  assert.equal(digest.counts.opened, 7); // feed + six details
  assert.equal(digest.phases.find(phase => phase.type === 'open_batch').opened, 6);
  assert.ok(digest.errors.some(item => item.code === 'QUOTA_EXCEEDED'));
});

test('P2: a safe default open_batch with read chunks until every detail opens', async context => {
  const f = fixture(context);
  const urls = Array.from({ length: 10 }, (_, index) => url(`/detail/${index}`));
  const digest = await run(f, { safety: { profile: 'safe' }, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    // Reads close each chunk, so the profile's three free detail slots are reused; the whole
    // list opens even though it is larger than one safe batch.
    { type: 'open_batch', urls, referrer: url('/explore'), read: { maxChars: 500 } }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.counts.opened, 11);
  assert.equal(digest.counts.read, 10);
  assert.equal(digest.counts.closed, 11);
  assert.equal(digest.detailNavigations, 10);
  assert.equal(digest.peakTabs, 4);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P2: phase concurrency reports the largest ramp wave, not the lane pool', async context => {
  const f = fixture(context);
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: Array.from({ length: 5 }, (_, index) => url(`/ramp/${index}`)),
      batchSize: 5, ramp: [2, 3], referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.phases.find(phase => phase.type === 'open_batch').concurrency, 3);
});

test('P2: a challenge during an open_batch read keeps challenge, cooldownUntil and swept counts', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/2/.test(args.url)
      ? Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    // note/1 opens, note/2 challenges. The sibling sweep closes the feed and note/1 before the
    // read block runs, so close_opened reports nothing closed and the read stops at check().
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, referrer: url('/explore'), read: {} }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'CHALLENGE');
  assert.equal(digest.challenge, true);
  assert.ok(digest.cooldownUntil);
  assert.match(digest.cooldownUntil, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(digest.counts.opened, 2);
  // Both swept tabs are counted even though close_opened saw them as skipped.
  assert.equal(digest.counts.closed, 2);
  // The skipped read reports CHALLENGE, not the generic STOPPED code.
  assert.ok(digest.errors.some(item => item.code === 'CHALLENGE'));
  assert.ok(!digest.errors.some(item => item.code === 'STOPPED'));
  assert.equal(f.bridge.calls.filter(call => call.action === 'read').length, 0);
  const live = f.archive.all().filter(item => item.mode !== 'closed');
  assert.equal(live.length, 1);
  assert.equal(live[0].mode, 'human');
});

test('P2: a read_batch challenge sweep is counted in counts.closed', async context => {
  const f = fixture(context, {
    bridgeOptions: { onRead: () => Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), as: 'opened' },
    { type: 'read_batch', from: '$opened', concurrency: 1 }
  ] });
  assert.equal(digest.challenge, true);
  assert.equal(digest.reason, 'CHALLENGE');
  assert.equal(digest.counts.opened, 3);
  // The sweep closed the feed and the still-unread sibling; the challenged tab stays human.
  assert.equal(digest.counts.closed, 2);
  assert.equal(f.archive.all().filter(item => item.mode === 'human').length, 1);
});

test('run artifacts can be listed, shown and cleared from the CLI', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-runs-cli-'));
  try {
    const store = createRunStore({ stateDir });
    const first = 'a'.repeat(36), second = 'b'.repeat(36);
    store.write(first, {
      ok: true, partial: false, reason: null, name: 'first', finishedAt: '2026-12-01T10:00:00.000Z',
      elapsedMs: 1200, peakTabs: 3, navigations: 4, detailNavigations: 2
    });
    store.write(second, {
      ok: false, partial: true, reason: 'CHALLENGE', name: 'second', finishedAt: '2026-12-02T10:00:00.000Z',
      elapsedMs: 800, peakTabs: 2, navigations: 2, detailNavigations: 1
    });
    const env = { ...process.env, TAB_FERRE_HOME: stateDir };
    const listed = JSON.parse(execFileSync(process.execPath, [cli, 'runs', 'list'], { encoding: 'utf8', env }));
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 2);
    assert.equal(listed.retentionDays, 7);
    assert.equal(listed.runs[0].runId, second);
    assert.equal(listed.runs[0].reason, 'CHALLENGE');
    assert.equal(listed.runs[1].detailNavigations, 2);
    const shown = JSON.parse(execFileSync(process.execPath, [cli, 'runs', 'show', first], { encoding: 'utf8', env }));
    assert.equal(shown.name, 'first');
    assert.throws(
      () => execFileSync(process.execPath, [cli, 'runs', 'show', 'f'.repeat(36)], { encoding: 'utf8', stdio: 'pipe', env }),
      /NOT_FOUND|Unknown or expired run/
    );
    const cleared = JSON.parse(execFileSync(process.execPath, [cli, 'runs', 'clear'], { encoding: 'utf8', env }));
    assert.equal(cleared.deleted, 2);
    assert.equal(store.list().length, 0);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test('a budget exhausted before a step returns partial with a reason and closes its tabs', async context => {
  let f;
  f = fixture(context, {
    onSleep: () => f.advance(2000)
  });
  const digest = await run(f, { budgetMs: 1000, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: Array.from({ length: 9 }, (_, i) => url(`/note/${i}`)), batchSize: 9, referrer: url('/explore'), as: 'opened' },
    { type: 'close_batch', from: '$opened', as: 'closed' },
    { type: 'open_batch', urls: [url('/note/extra')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'BUDGET_EXCEEDED');
  assert.ok(digest.errors.some(error => error.code === 'BUDGET_EXCEEDED'));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('a challenge in a batch sets stop-all, returns partial and writes a cooldown', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/2/.test(args.url)
      ? Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: Array.from({ length: 4 }, (_, i) => url(`/note/${i}`)), batchSize: 4, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.challenge, true);
  assert.equal(digest.reason, 'CHALLENGE');
  assert.deepEqual(digest.reasons, ['CHALLENGE']);
  assert.ok(digest.cooldownUntil);
  assert.equal(f.safety.status().cooldownActive, true);
  // The challenged tab is intentionally handed off to the human, not closed.
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 1);
  assert.equal(f.archive.all().find(item => item.mode !== 'closed').mode, 'human');
  // The persisted cooldown rejects every later workflow, not just high-risk hosts.
  const rejected = await run(f, { steps: [{ type: 'pause', ms: 1 }] });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'COOLDOWN');
});

test('an active cooldown rejects the whole workflow before any tab opens', async context => {
  const f = fixture(context);
  f.safety.challenge({ owner, session: 'seed-session', origin: 'https://www.xiaohongshu.com' });
  const before = f.bridge.calls.length;
  const digest = await run(f, { steps: feedSteps('section.card') });
  assert.equal(digest.ok, false);
  assert.equal(digest.reason, 'COOLDOWN');
  assert.ok(digest.reasons.includes('COOLDOWN'));
  assert.ok(digest.cooldownUntil);
  assert.equal(f.bridge.calls.length, before);
});

test('an external abort breaks an in-flight pacing wait immediately', async context => {
  const controller = new AbortController();
  let waited = 0;
  const f = fixture(context, {
    signal: controller.signal,
    onSleep: () => { waited++; controller.abort(); }
  });
  // Drain the safe burst so the batch must wait for a pacing token.
  for (let index = 0; index < 4; index++) await f.workspace.open(owner, { url: url(`/seed/${index}`), name: 'seed', new_round: index === 0 }, f.now());
  for (const session of f.archive.all()) await f.workspace.perform({ owner }, session.id, 'close', {});
  const digest = await run(f, { steps: [
    { type: 'open_batch', urls: [url('/detail/1')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'CANCELLED');
  assert.ok(waited >= 1, 'the pacing wait was entered');
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('a sibling stop-all interrupts the pacing wait and closes the batch tabs', async context => {
  let f;
  f = fixture(context, {
    onSleep: () => f.safety.stop(owner, { reason: 'sibling-halt' })
  });
  for (let index = 0; index < 4; index++) await f.workspace.open(owner, { url: url(`/seed/${index}`), name: 'seed', new_round: index === 0 }, f.now());
  for (const session of f.archive.all()) await f.workspace.perform({ owner }, session.id, 'close', {});
  const digest = await run(f, { steps: [
    { type: 'open_batch', urls: [url('/detail/1')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.reason, 'STOPPED');
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('the digest caps read bodies to snippets and the artifact redacts every token', async context => {
  const f = fixture(context);
  const digest = await run(f, { budgetMs: 120000, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'extract', session: '$feed', root: 'section.card', limit: 1, fields, as: 'cards' },
    { type: 'open_batch', from: '$cards', field: 'href', batchSize: 1, referrer: url('/explore'), read: {}, as: 'reads' }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  const artifact = JSON.parse(readFileSync(digest.artifact, 'utf8'));
  const read = artifact.steps.find(step => step.name === 'reads');
  assert.ok(read);
  assert.ok(digest.reads.some(item => item.snippet?.length <= 1201));
  assert.ok(read.result.sessions.some(item => item.read?.text?.length > 1201));
  assert.ok(!JSON.stringify(artifact).includes('tok-'));
  assert.ok(!JSON.stringify(artifact).includes('secret-123'));
  assert.match(JSON.stringify(artifact), /xsec_token=redacted/);
});

test('run artifacts expire after seven days', async () => {
  const realNow = Date.now();
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-runs-'));
  try {
    let current = 1_000_000;
    const store = createRunStore({ stateDir });
    const path = store.write('a'.repeat(36), { ok: true });
    assert.ok(readFileSync(path, 'utf8').includes('"ok"'));
    // Artifact retention follows file mtime; the harness uses a virtual clock, so simulate an
    // artifact created seven days ago the same way a real host would see it.
    const { utimesSync } = await import('node:fs');
    const old = (realNow - runRetentionMs - 1) / 1000;
    utimesSync(path, old, old);
    assert.equal(store.read('a'.repeat(36)), null);
    store.prune();
    assert.throws(() => readFileSync(path), /ENOENT/);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test('workflow and workflow_status are exposed through MCP, RPC and the CLI', async context => {
  const full = toolList('full'), core = toolList('core');
  for (const tools of [full, core]) {
    assert.ok(tools.some(tool => tool.name === 'tab_ferre_workflow'));
    assert.ok(tools.some(tool => tool.name === 'tab_ferre_workflow_status'));
  }
  assert.deepEqual(full.find(tool => tool.name === 'tab_ferre_workflow_status').inputSchema.required, ['runId']);
  const f = fixture(context);
  const rpc = createRpc({ workspace: f.workspace, workflow: f.workflow });
  const digest = await rpc({ action: 'workflow', args: { name: 'fixture', steps: [{ type: 'pause', ms: 1 }] }, owner });
  assert.equal(digest.ok, true);
  const status = await rpc({ action: 'workflow_status', args: { runId: digest.runId }, owner });
  assert.equal(status.runId, digest.runId);
  assert.equal(status.state, 'done');
  assert.throws(() => execFileSync(process.execPath, [cli, 'workflow-status'], { encoding: 'utf8', stdio: 'pipe' }),
    /Expected RUN_ID/);
  const file = join(f.stateDir, 'definition.json');
  writeFileSync(file, JSON.stringify({ name: 'fixture', steps: [{ type: 'pause', ms: 1 }] }));
  // Point the CLI at an isolated empty home so a running user host cannot answer it.
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-cli-'));
  try {
    assert.throws(() => execFileSync(process.execPath, [cli, 'workflow', file], {
      encoding: 'utf8', stdio: 'pipe', env: { ...process.env, TAB_FERRE_HOME: home }
    }), /Chrome host offline|Chrome is not running|Unknown session/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('P0-2: URLs and tokens in error text never reach the digest or artifact', async context => {
  const token = 'tok-secret-redaction';
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/1/.test(args.url)
      ? Object.assign(new Error(`open rejected at ${url('/note/1', token)}`), { code: 'ACTION_FAILED', status: 409 })
      : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.ok(!JSON.stringify(digest).includes(token));
  assert.match(JSON.stringify(digest), /xsec_token=redacted/);
  const artifact = readFileSync(digest.artifact, 'utf8');
  assert.ok(!artifact.includes(token));
  assert.match(artifact, /xsec_token=redacted/);
});

test('P0-3: cancelling during read_batch returns partial and closes the read tabs', async context => {
  const controller = new AbortController();
  const f = fixture(context, {
    signal: controller.signal,
    bridgeOptions: { onRead: () => { controller.abort(); } }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2'), url('/detail/3')], batchSize: 3, referrer: url('/explore'), as: 'opened' },
    { type: 'read_batch', from: '$opened', concurrency: 1 },
    { type: 'open', url: url('/after-cancel') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'CANCELLED');
  assert.ok(digest.reasons.includes('CANCELLED'));
  assert.equal(f.bridge.calls.filter(call => call.action === 'open' && call.args.url.includes('/after-cancel')).length, 0);
  assert.equal(digest.phases.find(phase => phase.type === 'read_batch').count, digest.counts.read);
  assert.ok(f.archive.all().filter(item => item.mode !== 'closed').length === 0);
});

test('P1-5: safe profile caps consecutive open steps at four tabs and returns partial', async context => {
  const f = fixture(context);
  const digest = await run(f, { safety: { profile: 'safe' }, steps: Array.from({ length: 5 }, (_, index) =>
    ({ type: 'open', url: url(`/s${index}`) })) });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'QUOTA_EXCEEDED');
  assert.equal(digest.counts.opened, 4);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P1-6: runtime detail URLs that leave the workflow origin make the run partial', async context => {
  const f = fixture(context, {
    bridgeOptions: { rowHref: index => `https://other.test/note/${index}` }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'extract', session: '$feed', root: 'section.card', limit: 1, fields, as: 'cards' },
    { type: 'open_batch', from: '$cards', field: 'href', batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'ORIGIN_MISMATCH');
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P1-8: an async workflow returns a runId and workflow_status recovers the digest', async context => {
  const f = fixture(context);
  const started = await f.workflow.run({ name: 'async-fixture', async: true, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'extract', session: '$feed', root: 'section.card', limit: 2, fields, as: 'cards' }
  ] });
  assert.equal(started.state, 'running');
  assert.ok(started.runId);
  const status = await settle(f, started.runId);
  assert.equal(status.state, 'done');
  assert.equal(status.runId, started.runId);
  assert.equal(status.ok, true);
  assert.equal(status.cards.length, 2);
  // A status read from the artifact keeps the digest surface and never re-sends full bodies.
  const diskWorkflow = createWorkflow({ workspace: f.workspace, safety: f.safety, stateDir: f.stateDir });
  const restored = diskWorkflow.status(started.runId);
  assert.equal(restored.state, 'done');
  assert.equal(restored.steps, undefined);
  assert.equal(restored.cards.length, 2);
});

test('P1-8: workflow_status cancel stops a running workflow', async context => {
  const f = fixture(context);
  const started = await f.workflow.run({ name: 'async-cancel', async: true, steps: [
    { type: 'pause', ms: 10000 }
  ] });
  const cancelling = f.workflow.status(started.runId, { cancel: true });
  assert.equal(cancelling.state, 'cancelling');
  const status = await settle(f, started.runId);
  assert.equal(status.state, 'done');
  assert.equal(status.reason, 'CANCELLED');
  assert.ok(status.reasons.includes('CANCELLED'));
});

test('P0: workflow guard does not double-charge open_batch navigations', async context => {
  const f = fixture(context);
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2'), url('/note/3')], batchSize: 3, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.navigations, 4);
  assert.equal(f.safety.status(owner).navigationsLastMinute, 4);
  assert.equal(f.bridge.calls.filter(call => call.action === 'open').length, 4);
});

test('P1-5: close_batch keeps the active-tab budget accurate for a following open', async context => {
  const f = fixture(context, { virtualPause: true });
  const digest = await run(f, { safety: { profile: 'safe' }, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2'), url('/note/3')], batchSize: 3, referrer: url('/explore'), as: 'opened' },
    { type: 'close_batch', from: '$opened', as: 'closed' },
    { type: 'pause', ms: 10000 },
    { type: 'open', url: url('/after-close') }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.phases.find(phase => phase.type === 'close_batch').count, 3);
  assert.equal(digest.counts.closed, 5);
  assert.equal(digest.counts.opened, 5);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P0: cancelling during the final successful open still reports CANCELLED', async context => {
  const controller = new AbortController();
  const f = fixture(context, {
    signal: controller.signal,
    bridgeOptions: { onOpen: () => { controller.abort(); } }
  });
  const digest = await run(f, { steps: [{ type: 'open', url: url('/cancel-open-done') }] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'CANCELLED');
  assert.ok(digest.reasons.includes('CANCELLED'));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P0-2: prefixed and bare sensitive keys are redacted in errors, read snippets and artifacts', async context => {
  const errorToken = 'err-' + 'xh373' + '-mou', readToken = 'rd-' + 'p8vx3' + '-n5r';
  const errorKeys = `prefix_xsec_token=${errorToken} my_token=${errorToken}2 auth_code=${errorToken}3 ` +
    `accessToken=${errorToken}4 {"token":"${errorToken}5"} token:${errorToken}6 sessionId=${errorToken}7 key=${errorToken}8 ` +
    'statusCode=200 sortKey=name sessionCount=3 design=ok';
  const failing = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/1/.test(args.url)
      ? Object.assign(new Error(`blocked ${errorKeys}`), { code: 'ACTION_FAILED', status: 409 })
      : null }
  });
  const failed = await run(failing, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(failed.ok, false);
  for (const token of [`${errorToken}`, `${errorToken}2`, `${errorToken}3`, `${errorToken}4`,
    `${errorToken}5`, `${errorToken}6`, `${errorToken}7`, `${errorToken}8`]) {
    const serialized = JSON.stringify(failed);
    const at = serialized.indexOf(token);
    assert.ok(at < 0, serialized.slice(Math.max(0, at - 400), at + 200));
    assert.ok(!JSON.stringify(failed.phases).includes(token));
    assert.ok(!readFileSync(failed.artifact, 'utf8').includes(token));
  }
  // Generic words are only sensitive as complete keys, so ordinary fields survive.
  for (const kept of ['statusCode=200', 'sortKey=name', 'sessionCount=3', 'design=ok'])
    assert.ok(JSON.stringify(failed).includes(kept), `${kept} was over-redacted`);

  const reading = fixture(context, {
    bridgeOptions: { readText: `plain prefix_xsec_token=${readToken} my_token=${readToken}2 auth_code=${readToken}3 ` +
      `accessToken=${readToken}4 {"token":"${readToken}5"} token:${readToken}6 ` +
      `{"token":"${readToken}7\\"escaped"} {"token":{"inner":"keep"}} ` +
      `Authorization: Bearer ${readToken}8, next=keep end ` +
      'statusCode=200 sortKey=name sessionCount=3 design=ok country_code=CN' }
  });
  const read = await run(reading, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1')], batchSize: 1, referrer: url('/explore'), read: {} }
  ] });
  assert.equal(read.ok, true, JSON.stringify(read.errors));
  for (const token of [`${readToken}`, `${readToken}2`, `${readToken}3`, `${readToken}4`,
    `${readToken}5`, `${readToken}6`, `${readToken}7`, `${readToken}8`]) {
    assert.ok(!JSON.stringify(read).includes(token));
    assert.ok(!readFileSync(read.artifact, 'utf8').includes(token));
  }
  assert.match(read.reads[0].snippet, /xsec_token=redacted/);
  assert.match(read.reads[0].snippet, /auth_code=redacted/);
  assert.match(read.reads[0].snippet, /next=keep/);
  assert.match(read.reads[0].snippet, /\{"token":\{"inner":"keep"\}\}/);
  for (const kept of ['statusCode=200', 'sortKey=name', 'sessionCount=3', 'design=ok', 'country_code=CN'])
    assert.ok(read.reads[0].snippet.includes(kept), `${kept} was over-redacted`);
});

test('P1-7: an internal budget abort does not also report CANCELLED', async context => {
  let f;
  f = fixture(context, { onSleep: () => f.advance(2000) });
  const digest = await run(f, { budgetMs: 1000, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: Array.from({ length: 9 }, (_, i) => url(`/note/${i}`)), batchSize: 9, referrer: url('/explore'), as: 'opened' },
    { type: 'close_batch', from: '$opened', as: 'closed' },
    { type: 'open_batch', urls: [url('/note/extra')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.reason, 'BUDGET_EXCEEDED');
  assert.deepEqual(digest.reasons, ['BUDGET_EXCEEDED']);
});

test('P0: cancelling during the last wave of open_batch still reports CANCELLED', async context => {
  const controller = new AbortController();
  const f = fixture(context, {
    signal: controller.signal,
    bridgeOptions: { onOpen: args => { if (/note\/2/.test(args.url)) controller.abort(); } }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'CANCELLED');
  assert.deepEqual(digest.reasons, ['CANCELLED']);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('P0-2: a cancel during final cleanup still marks the digest CANCELLED', async context => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(context, {
    bridgeOptions: { onClose: async () => { entered(); await gate; return { mode: 'closed' }; } }
  });
  const runState = await f.workflow.run({ name: 'cleanup-cancel', async: true, steps: [
    { type: 'open', url: url('/cleanup-cancel') }
  ] });
  await started;
  const cancelling = f.workflow.status(runState.runId, { cancel: true });
  assert.equal(cancelling.state, 'cancelling');
  release();
  const status = await settle(f, runState.runId);
  assert.equal(status.ok, false);
  assert.equal(status.partial, true);
  assert.equal(status.reason, 'CANCELLED');
  assert.deepEqual(status.reasons, ['CANCELLED']);
});

test('P0-3: a failed read item makes the workflow partial and is reported with its session', async context => {
  let reads = 0;
  const f = fixture(context, {
    bridgeOptions: { onRead: () => (++reads === 2
      ? Object.assign(new Error('read blocked'), { code: 'ACTION_FAILED' }) : null) }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), as: 'opened' },
    { type: 'read_batch', from: '$opened', concurrency: 1 }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  const readPhase = digest.phases.find(phase => phase.type === 'read_batch');
  assert.equal(readPhase.count, 1);
  assert.ok(readPhase.errors.length >= 1);
  const error = digest.errors.find(item => item.type === 'read_batch');
  assert.ok(error?.failures?.length >= 1);
  assert.match(error.failures[0].session, /^[0-9a-f-]{36}$/);
});

test('P0-3: a persistent close failure is retried, reported and leaves a partial digest', async context => {
  let closes = 0, feedId;
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: (args, id) => { if (/explore/.test(args.url)) feedId = id; return null; },
      onClose: () => { closes++; return new Error('close blocked'); }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1')], batchSize: 1, referrer: url('/explore'), as: 'opened' },
    { type: 'close_batch', from: '$opened' }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  // close_batch + one retry, plus the feed's endRound attempt and its retry.
  assert.ok(closes >= 3);
  assert.ok(digest.errors.some(item => item.type === 'close_batch' && item.failures?.length));
  assert.ok(digest.counts.failed >= 1);
  assert.ok(digest.phases.find(phase => phase.type === 'close_batch').errors.length >= 1);
  // The final sweep reports the residual tab by session id, not just a count.
  const cleanupError = digest.errors.find(item => item.phase === 'cleanup');
  assert.equal(cleanupError?.failures?.[0]?.session, feedId);
  assert.match(cleanupError?.failures?.[0]?.error || '', /close blocked/);
});

test('P2-5: the final cleanup retries a feed close that fails once', async context => {
  let feedId, closeAttempts = 0;
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: (args, id) => { if (/explore/.test(args.url)) feedId = id; return null; },
      onClose: id => {
        if (id !== feedId) return { mode: 'closed' };
        closeAttempts++;
        return closeAttempts === 1 ? new Error('close blocked once') : { mode: 'closed' };
      }
    }
  });
  const digest = await run(f, { steps: [{ type: 'open', url: url('/explore'), as: 'feed' }] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.partial, false);
  assert.equal(closeAttempts, 2);
  assert.equal(f.archive.get(feedId).mode, 'closed');
  assert.ok(!digest.errors.some(item => item.phase === 'cleanup'));
});

test('P0-3: a failed open in a batch is partial and reports the failed URL', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/2/.test(args.url)
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  const error = digest.errors.find(item => item.type === 'open_batch');
  assert.ok(error?.failures?.some(item => item.error.includes('open blocked')));
});

test('P0-4: a pause before open_batch does not supersede the feed round', async context => {
  const f = fixture(context, { virtualPause: true });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'pause', ms: 1000 },
    { type: 'open_batch', urls: [url('/detail/1')], batchSize: 1, referrer: url('/explore'), as: 'opened' },
    { type: 'scroll', session: '$feed', dy: 100 }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.phases.find(phase => phase.type === 'scroll').ok, true);
  assert.equal(f.bridge.calls.filter(call => call.action === 'scroll').length, 1);
});

test('P1-5: a challenge aborts a sibling in-flight open instead of waiting for it', async context => {
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: args => /challenge/.test(args.url)
        ? Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) : null,
      slowOpen: url => /slow/.test(url),
      slowOpenMs: 3000
    }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/challenge/1'), url('/slow/1')], batchSize: 2, referrer: url('/explore') }
  ] });
  assert.equal(digest.challenge, true);
  assert.ok(Date.now() - began < 2000, `challenge did not abort the sibling open in time: ${Date.now() - began}ms`);
  assert.equal(digest.partial, true);
});

test('P0-1: a failed read inside open_batch is partial and reported with its session', async context => {
  let reads = 0;
  const failingRead = () => (++reads === 2
    ? Object.assign(new Error('detail read blocked'), { code: 'ACTION_FAILED' }) : null);
  const f = fixture(context, { bridgeOptions: { onRead: failingRead } });
  const steps = [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), read: { concurrency: 1 } }
  ];
  const digest = await run(f, { steps });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, null);
  assert.equal(digest.counts.read, 1);
  const error = digest.errors.find(item => item.phase === 'read');
  assert.equal(error?.failures?.length, 1);
  assert.equal(error?.code, 'ACTION_FAILED');
  assert.match(error.failures[0].session, /^[0-9a-f-]{36}$/);
  assert.match(error.failures[0].error, /detail read blocked/);
  const phase = digest.phases.find(item => item.type === 'open_batch');
  assert.ok(phase.errors.some(item => /detail read blocked/.test(item.error)));

  // The async status path must keep those errors after steps are stripped.
  let asyncReads = 0;
  const asyncF = fixture(context, {
    bridgeOptions: { onRead: () => (++asyncReads === 2
      ? Object.assign(new Error('detail read blocked'), { code: 'ACTION_FAILED' }) : null) }
  });
  const started = await run(asyncF, { async: true, steps });
  const status = await settle(asyncF, started.runId);
  assert.equal(status.ok, false);
  assert.equal(status.partial, true);
  assert.ok(status.errors.some(item => item.phase === 'read' && item.failures?.length === 1));
});

test('P0-1: a cooldown during open_batch reads stops later reads and reports COOLDOWN', async context => {
  let reads = 0;
  let f;
  f = fixture(context, {
    bridgeOptions: {
      onRead: () => {
        if (++reads === 1) f.safety.challenge({ owner, origin: url('/explore'), reason: 'challenge' });
        return null;
      }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), read: { concurrency: 1 } }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'COOLDOWN');
  assert.deepEqual(digest.reasons, ['COOLDOWN']);
  assert.ok(digest.cooldownUntil);
  assert.equal(digest.counts.read, 1);
  assert.equal(f.bridge.calls.filter(call => call.action === 'read').length, 1);
  assert.ok(digest.errors.some(item => item.phase === 'read' && item.code === 'COOLDOWN'));
});

test('P0-2: challenge cleanup is bounded when close queues behind a slow open', async context => {
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: args => /challenge/.test(args.url)
        ? Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) : null,
      slowOpen: target => /slow/.test(target),
      slowOpenMs: 3000,
      onClose: () => new Promise(() => {})
    }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/challenge/1'), url('/slow/1')], batchSize: 2, referrer: url('/explore') }
  ] });
  const elapsed = Date.now() - began;
  assert.equal(digest.challenge, true, JSON.stringify({
    reason: digest.reason, reasons: digest.reasons, errors: digest.errors
  }));
  assert.ok(elapsed < 2000, `challenge cleanup kept the run ${elapsed}ms`);
  assert.equal(digest.partial, true);
  assert.ok(digest.errors.some(item => item.phase === 'cleanup' && item.code === 'OUTCOME_UNKNOWN'));
});

test('P1-4: a read_batch item failure leaves the feed and sibling tabs to normal cleanup', async context => {
  let feedId, reads = 0;
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: (args, id) => { if (/explore/.test(args.url)) feedId = id; return null; },
      onRead: () => (++reads === 2
        ? Object.assign(new Error('read blocked'), { code: 'ACTION_FAILED' }) : null),
      onClose: id => id === feedId ? new Error('feed close blocked') : { mode: 'closed' }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), as: 'opened' },
    { type: 'read_batch', from: '$opened', concurrency: 1 }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  const readError = digest.errors.find(item => item.type === 'read_batch');
  assert.equal(readError?.failures?.length, 1);
  // The item failure must not trigger the stop-only whole-set close.
  assert.ok(!digest.errors.some(item => item.type === 'read_batch' && item.phase === 'close'));
  const cleanupError = digest.errors.find(item => item.phase === 'cleanup');
  assert.equal(cleanupError?.failures?.[0]?.session, feedId);
  assert.match(cleanupError?.failures?.[0]?.error || '', /feed close blocked/);
});

test('P2-6: an ordinary first-batch open failure does not stop later batches', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/1/.test(args.url)
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2'), url('/note/3')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.counts.opened, 3);
  assert.equal(digest.counts.failed, 1);
  const opened = f.bridge.calls.filter(call => call.action === 'open').map(call => call.args.url);
  assert.ok(opened.some(target => /note\/2/.test(target)));
  assert.ok(opened.some(target => /note\/3/.test(target)));
  const error = digest.errors.find(item => item.type === 'open_batch');
  assert.ok(error?.failures?.some(item => /open blocked/.test(item.error)));
});

test('P0: a read_batch challenge is bounded by the run cleanup budget', async context => {
  let challengedId;
  const f = fixture(context, {
    bridgeOptions: {
      onRead: id => {
        challengedId = id;
        return Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 });
      },
      onClose: () => new Promise(() => {})
    }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), as: 'opened' },
    { type: 'read_batch', from: '$opened', concurrency: 1 }
  ] });
  const elapsed = Date.now() - began;
  assert.equal(digest.challenge, true);
  assert.ok(elapsed < 2000, `challenge read cleanup kept the run ${elapsed}ms`);
  assert.equal(digest.partial, true);
  // The challenged tab was handed to the human; a close timeout must only flag agent tabs.
  const closeFailures = digest.errors
    .filter(item => item.phase === 'close' || item.phase === 'cleanup')
    .flatMap(item => item.failures || []);
  assert.ok(!closeFailures.some(item => item.session === challengedId));
});

test('P1: a normal slow cleanup waits for every close instead of reporting OUTCOME_UNKNOWN', async context => {
  const f = fixture(context, {
    bridgeOptions: {
      onClose: async () => {
        await new Promise(resolve => setTimeout(resolve, 200));
        return { mode: 'closed' };
      }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: Array.from({ length: 9 }, (_, i) => url(`/note/${i}`)), batchSize: 9, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.partial, false);
  assert.equal(digest.counts.closed, 10);
  assert.ok(!digest.errors.some(item => item.phase === 'cleanup'));
});

test('P1: open_batch without batchSize defaults to one full batch', async context => {
  const single = fixture(context);
  const one = await run(single, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1')], referrer: url('/explore') }
  ] });
  assert.equal(one.ok, true, JSON.stringify(one.errors));
  assert.equal(one.counts.opened, 2);
  const multi = fixture(context);
  const many = await run(multi, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2'), url('/detail/3')], referrer: url('/explore') }
  ] });
  assert.equal(many.ok, true, JSON.stringify(many.errors));
  assert.equal(many.counts.opened, 4);
});

test('P1: an open failure stops the rest of its batch but later batches still run', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/1/.test(args.url)
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2'), url('/note/3')], batchSize: 2, concurrency: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  const opened = f.bridge.calls.filter(call => call.action === 'open').map(call => call.args.url);
  assert.ok(!opened.some(target => /note\/2/.test(target)), 'the rest of the failed batch must not open');
  assert.ok(opened.some(target => /note\/3/.test(target)), 'the next batch must still run');
  assert.equal(digest.counts.opened, 2);
});

test('P2: read_batch reports cooldownUntil when a read is stopped by cooldown', async context => {
  let reads = 0;
  let f;
  f = fixture(context, {
    bridgeOptions: {
      onRead: () => {
        if (++reads === 1) f.safety.challenge({ owner, origin: url('/explore'), reason: 'challenge' });
        return null;
      }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2, referrer: url('/explore'), as: 'opened' },
    { type: 'read_batch', from: '$opened', concurrency: 1 }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'COOLDOWN');
  assert.ok(digest.cooldownUntil);
  assert.equal(digest.counts.read, 1);
  assert.ok(digest.errors.some(item => item.type === 'read_batch' && item.code === 'COOLDOWN'));
});

test('P2: open_batch counts tabs closed by its own failure cleanup', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/2/.test(args.url)
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  // note/1 is closed by close_opened; the feed is closed by the final cleanup.
  assert.equal(digest.counts.opened, 2);
  assert.equal(digest.counts.closed, 2, JSON.stringify({
    counts: digest.counts, errors: digest.errors,
    cleanup: digest.phases.find(item => item.type === 'open_batch')
  }));
  assert.equal(digest.counts.failed, 1);
  // peak counts the failed open's session record too: feed + note/1 + note/2 were recorded
  // before close_opened swept the group.
  assert.equal(digest.peakTabs, 3);
});

test('P2: open_batch cleanup failures are reported with their session ids', async context => {
  let noteId;
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: (args, id) => {
        if (/note\/1/.test(args.url)) noteId = id;
        return /note\/2/.test(args.url)
          ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null;
      },
      onClose: id => id === noteId ? new Error('close blocked') : { mode: 'closed' }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  const cleanup = digest.errors.find(item => item.type === 'open_batch' && item.phase === 'cleanup');
  assert.equal(cleanup?.failures?.[0]?.session, noteId);
  assert.match(cleanup?.failures?.[0]?.error || '', /close blocked/);
  assert.ok(digest.counts.failed >= 1);
});

test('P0: open_batch challenge does not report the handed-off human tab as a cleanup failure', async context => {
  let challengedId;
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: (args, id) => {
        if (/challenge/.test(args.url)) challengedId = id;
        return /challenge/.test(args.url)
          ? Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409 }) : null;
      }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/challenge/1')], batchSize: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.challenge, true);
  assert.equal(digest.partial, true);
  // close_opened skips the human tab stopAfterChallenge handed off; no ACTION_FAILED cleanup.
  assert.ok(!digest.errors.some(item => item.phase === 'cleanup' && item.code === 'ACTION_FAILED'));
  const cleanupFailures = digest.errors
    .filter(item => item.phase === 'cleanup')
    .flatMap(item => item.failures || []);
  assert.ok(!cleanupFailures.some(item => item.session === challengedId));
});

test('P0: a rejected final endRound still returns a digest and clears running', async context => {
  const f = fixture(context);
  f.workspace.endRound = async () => {
    throw Object.assign(new Error('extension disconnected'), { code: 'EXTENSION_OFFLINE' });
  };
  const digest = await run(f, { steps: [{ type: 'open', url: url('/explore') }] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  const cleanup = digest.errors.find(item => item.phase === 'cleanup');
  assert.match(cleanup?.error || '', /extension disconnected/);
  assert.equal(cleanup?.code, 'EXTENSION_OFFLINE');
  assert.ok(digest.artifact);
  assert.equal(f.workflow.running, 0);
});

test('P2: peakTabs counts an opening tab created by a failed open', async context => {
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: args => /note\/1/.test(args.url)
        ? Object.assign(new Error('open outcome unknown'), { code: 'OUTCOME_UNKNOWN' }) : null
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, concurrency: 2, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  // feed + note/1 (opening, later swept) + note/2 coexisted at the peak.
  assert.equal(digest.counts.opened, 2);
  assert.equal(digest.counts.closed, 3);
  assert.equal(digest.peakTabs, 3);
});

test('P2: a cleaned-up open_batch group is not read after close_opened', async context => {
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: args => /note\/1/.test(args.url)
        ? Object.assign(new Error('open outcome unknown'), { code: 'OUTCOME_UNKNOWN' }) : null
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, concurrency: 2, referrer: url('/explore'), read: {} }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.counts.read, 0);
  assert.equal(digest.counts.failed, 1);
  assert.equal(f.bridge.calls.filter(call => call.action === 'read').length, 0);
  assert.ok(!JSON.stringify(digest.errors).includes('NO_SUCH_TAB'));
});

test('P2: open_batch records cooldownUntil when a later wave is blocked by cooldown', async context => {
  let f;
  let triggered = false;
  f = fixture(context, {
    bridgeOptions: {
      onOpen: args => {
        if (!triggered && /note\/1/.test(args.url)) {
          triggered = true;
          f.safety.challenge({ owner, origin: url('/explore'), reason: 'challenge' });
        }
        return null;
      }
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, concurrency: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  assert.equal(digest.reason, 'COOLDOWN');
  assert.ok(digest.cooldownUntil);
  assert.ok(digest.errors.some(item => item.type === 'open_batch' && item.code === 'COOLDOWN'));
});

test('P2: batchSize defaults to one full batch, not to concurrency', async context => {
  const f = fixture(context, {
    bridgeOptions: { onOpen: args => /note\/1/.test(args.url)
      ? Object.assign(new Error('open blocked'), { code: 'ACTION_FAILED', status: 409 }) : null }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2'), url('/note/3')], concurrency: 1, referrer: url('/explore') }
  ] });
  assert.equal(digest.ok, false);
  // All three URLs form one batch; the first failure stops note/2 and note/3.
  assert.equal(digest.counts.opened, 1);
  assert.equal(digest.counts.failed, 1);
  const opened = f.bridge.calls.filter(call => call.action === 'open').map(call => call.args.url);
  assert.ok(!opened.some(target => /note\/2/.test(target)));
  assert.ok(!opened.some(target => /note\/3/.test(target)));
});
