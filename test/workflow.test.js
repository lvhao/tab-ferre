import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import v8 from 'node:v8';
import { createSafety } from '../src/safety.js';
import { redactDeep } from '../src/redact.js';
import {
  createWorkflow, normalizeWorkflow, createRunStore, runRetentionMs, defaultBudgetMs, retainedRunLimit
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
    // The real Archive.prune keeps the 20 newest closed records; a no-op fake would grow without
    // bound over a long run and hide (or fake) a retention regression.
    prune() {
      const closed = [...sessions.values()]
        .filter(item => item.mode === 'closed')
        .sort((left, right) => right.created - left.created);
      for (const item of closed.slice(20)) sessions.delete(item.id);
    }
  };
}

// A fixture bridge driven by an in-memory fake page: `extract` returns synthetic rows with
// both a redacted href and a private raw href (the same contract as the extension), `read`
// returns a long body that the digest must reduce to a snippet, and `scroll` advances the
// virtual page. Optional hooks inject CHALLENGE or slow navigation waits.
function fakeBridge({ onOpen, onRead, onExtract, onClose, rowHref, readText, readUrl, slowOpen, slowOpenMs = 3000, slowClose, slowCloseMs = 500, closeIgnoresSignal = false } = {}) {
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
          title: `Detail ${id.slice(0, 6)}`, url: readUrl ?? url(`/detail/${id.slice(0, 6)}`, 'secret-123'),
          text: readText ?? 'A'.repeat(5000), readyState: 'complete', truncated: true
        };
      }
      if (action === 'close') {
        if (slowClose?.(id)) {
          if (closeIgnoresSignal) {
            // A bridge/extension that does not honor AbortSignal. The workflow deadline must
            // still return promptly instead of waiting out this close.
            await new Promise(resolve => {
              const timer = setTimeout(resolve, slowCloseMs);
              timer.unref?.();
            });
          } else {
            await new Promise((resolve, reject) => {
              if (options.signal?.aborted) {
                reject(Object.assign(new Error('close aborted'), { code: 'STOPPED' }));
                return;
              }
              const timer = setTimeout(resolve, slowCloseMs);
              options.signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(Object.assign(new Error('close aborted'), { code: 'STOPPED' }));
              }, { once: true });
            });
          }
        }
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

function fixture(context, {
  bridgeOptions = {}, env = {}, signal = null, onSleep, virtualPause = false, cleanupMs, workspaceSleep,
  ownerForRun, storeFor
} = {}) {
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
    sleep: workspaceSleep ?? (async () => {}),
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10', ...env })
  });
  // The test's virtual clock can only be advanced by safety sleeps; workflow `pause` steps use
  // real timers with signal support. No test sleeps for wall-clock time.
  const workflow = createWorkflow({
    workspace, safety, stateDir, now: () => current, signal, ownerForRun: ownerForRun ?? (() => owner), cleanupMs,
    store: storeFor ? storeFor(stateDir) : null,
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
const abortableSleep = (ms, { signal } = {}) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(Object.assign(new Error('aborted'), { code: 'STOPPED' }));
    return;
  }
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(Object.assign(new Error('aborted'), { code: 'STOPPED' }));
  }, { once: true });
});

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
  assert.throws(() => normalizeWorkflow({ ...base, name: 'x'.repeat(25) }), /Invalid workflow name/);
  assert.doesNotThrow(() => normalizeWorkflow({ ...base, name: '中文流程' }));
  assert.throws(() => normalizeWorkflow({ ...base, steps: [
    { type: 'pause', ms: 1, timeoutMs: 30001 }
  ] }), /timeoutMs is out of range/);
  assert.throws(() => normalizeWorkflow({ ...base, steps: [
    { type: 'open', url: url('/a'), name: 'x'.repeat(25) }
  ] }), /name must be 1-24 characters/);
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

test('C8: the workflow definition name titles every open round', async context => {
  const f = fixture(context);
  const digest = await run(f, { name: '中文流程', steps: [
    { type: 'open', url: url('/explore'), as: 'feed' }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  const call = f.bridge.calls.find(item => item.action === 'open');
  assert.equal(call.args.title, '中文流程');
  assert.equal(f.archive.all()[0].roundName, '中文流程');
});

test('C8: only the first open step can name the workflow round', async context => {
  const f = fixture(context);
  const digest = await run(f, { name: '定义名', steps: [
    { type: 'open', url: url('/first'), as: 'first', name: '第一页' },
    { type: 'open', url: url('/second'), as: 'second' }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  const titles = f.bridge.calls.filter(item => item.action === 'open').map(item => item.args.title);
  assert.deepEqual(titles, ['第一页', '第一页']);
});

test('C8: a per-step timeout aborts the step and reports STEP_TIMEOUT', async context => {
  const f = fixture(context, {
    bridgeOptions: { slowOpen: target => /slow/.test(target), slowOpenMs: 3000 }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/slow'), as: 'slow', timeoutMs: 10 }
  ] });
  const elapsed = Date.now() - began;
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'STEP_TIMEOUT');
  assert.equal(digest.errors[0]?.code, 'STEP_TIMEOUT');
  assert.ok(elapsed < 1500, `step timeout kept the run ${elapsed}ms`);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('C8: an explicit step timeout also bounds a pause and reports STEP_TIMEOUT', async context => {
  const f = fixture(context, { virtualPause: true });
  const digest = await run(f, { steps: [{ type: 'pause', ms: 1000, timeoutMs: 10 }] });
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'STEP_TIMEOUT');
  assert.equal(digest.errors[0]?.code, 'STEP_TIMEOUT');
});

test('C8: a step deadline interrupts a slow close_batch', async context => {
  const f = fixture(context, {
    bridgeOptions: {
      slowClose: () => true, slowCloseMs: 500, closeIgnoresSignal: true
    }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'close_batch', sessions: ['$feed'], timeoutMs: 10 }
  ] });
  const elapsed = Date.now() - began;
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'STEP_TIMEOUT');
  assert.equal(digest.errors[0]?.code, 'STEP_TIMEOUT');
  assert.ok(elapsed < 150, `close_batch deadline kept the run ${elapsed}ms`);
  // The close was abandoned at the deadline; its in-flight cleanup still closes the tab.
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('C8: a step deadline interrupts an open_batch pacing pause', async context => {
  const f = fixture(context, {
    workspaceSleep: abortableSleep,
    bridgeOptions: {
      slowClose: () => true, slowCloseMs: 500, closeIgnoresSignal: true
    }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open_batch', urls: [url('/detail/1'), url('/detail/2')], batchSize: 2,
      ramp: [1, 1], batchPauseMs: 500, referrer: url('/explore'), timeoutMs: 10 }
  ] });
  const elapsed = Date.now() - began;
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'STEP_TIMEOUT');
  assert.equal(digest.errors[0]?.code, 'STEP_TIMEOUT');
  assert.ok(elapsed < 150, `open_batch pause kept the run ${elapsed}ms`);
  // The pause was abandoned at the deadline; its in-flight cleanup still closes the tab.
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
});

test('C8: a step deadline interrupts a read_batch loading retry', async context => {
  const f = fixture(context, {
    workspaceSleep: abortableSleep,
    bridgeOptions: {
      onRead: () => Object.assign(new Error('document loading'), { code: 'DOCUMENT_LOADING' }),
      slowClose: () => true, slowCloseMs: 500, closeIgnoresSignal: true
    }
  });
  const began = Date.now();
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'read_batch', sessions: ['$feed'], timeoutMs: 10 }
  ] });
  const elapsed = Date.now() - began;
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.equal(digest.reason, 'STEP_TIMEOUT');
  assert.equal(digest.errors[0]?.code, 'STEP_TIMEOUT');
  assert.ok(elapsed < 150, `read_batch retry kept the run ${elapsed}ms`);
  // The retry sleep was abandoned at the deadline; cleanup still closes the tab.
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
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
      ? Object.assign(new Error('Challenge page detected'),
        { code: 'CHALLENGE', status: 409, details: { tier: 3, kinds: ['account_locked'] } }) : null }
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
      ? Object.assign(new Error('Challenge page detected'),
        { code: 'CHALLENGE', status: 409, details: { tier: 3, kinds: ['account_locked'] } }) : null }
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

test('run artifacts expire after seven days and stay 0600 in a 0700 directory', async () => {
  const realNow = Date.now();
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-runs-'));
  try {
    const store = createRunStore({ stateDir });
    const token = ['res1', 'T3B'].join('');
    const path = store.write('a'.repeat(36), {
      ok: true, reads: [{ index: 0, url: url('/d', token), snippet: `token=${token}`, ok: true }]
    });
    const { statSync, utimesSync } = await import('node:fs');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(stateDir, 'runs')).mode & 0o777, 0o700);
    // RES1: the write is already redacted, so the artifact never held the seed on disk.
    assert.ok(!readFileSync(path, 'utf8').includes(token));
    // Artifact retention follows file mtime; the harness uses a virtual clock, so simulate an
    // artifact created seven days ago the same way a real host would see it.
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
  assert.match(read.reads[0].snippet, /\{"token":"redacted"\}/);
  for (const kept of ['statusCode=200', 'sortKey=name', 'sessionCount=3', 'design=ok', 'country_code=CN'])
    assert.ok(read.reads[0].snippet.includes(kept), `${kept} was over-redacted`);
});

test('C8: workflow digest and artifact redact read URL query and fragment credentials', async context => {
  const f = fixture(context, {
    bridgeOptions: { readUrl: 'https://fixture.test/detail/1?code=code-secret&note=42#access_token=hash-secret' }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/detail/1')], batchSize: 1, referrer: url('/explore'), read: {} }
  ] });
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.match(digest.reads[0].url, /code=redacted/);
  assert.match(digest.reads[0].url, /note=42/);
  assert.match(digest.reads[0].url, /#access_token=redacted/);
  assert.ok(!JSON.stringify(digest).includes('secret'));
  assert.ok(!readFileSync(digest.artifact, 'utf8').includes('secret'));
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

// ---------------------------------------------------------------------------------------------
// T3: workflow digest / artifact / run store redaction (plan §4 AC-11/12/15/16/19, §5.2
// N4/N5/RES1/RES4/C2/S1/S5, §5.3 seeds 11/18/19). Seeds are assembled at runtime so this file
// never contains a literal token-shaped string.
// ---------------------------------------------------------------------------------------------
const seed = (...parts) => parts.join('');
const scan = (value, seeds) => {
  const serialized = JSON.stringify(value);
  for (const item of seeds) {
    const at = serialized.indexOf(item);
    assert.ok(at < 0, `seed ${item} leaked: ${serialized.slice(Math.max(0, at - 200), at + 120)}`);
  }
};
const readSteps = (limit, read = { maxChars: 1200 }) => [
  { type: 'open', url: url('/explore'), as: 'feed' },
  { type: 'extract', session: '$feed', root: 'section.card', limit, fields, as: 'cards' },
  { type: 'open_batch', from: '$cards', field: 'href', batchSize: limit, referrer: url('/explore'), read }
];
// Hand-write a run artifact (the shape an older build or a person could have left) and read it
// back through the store, which must re-redact it without touching the file.
const readLegacy = (context, runId, value) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-legacy-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  mkdirSync(join(stateDir, 'runs'), { recursive: true, mode: 0o700 });
  const path = join(stateDir, 'runs', `${runId}.json`);
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  const before = readFileSync(path, 'utf8');
  return { read: createRunStore({ stateDir }).read(runId), path, before };
};

// AC-11 + AC-16 + AC-19 + S5 in one run: cards and read bodies carry seeds, a read fails with a
// URL seed, and the read body also carries every non-credential field AC-16 must preserve.
test('AC-11/16/19/S5: one digest run keeps codes/counts, redacts every seed and preserves ordinary fields', async context => {
  const card = seed('card', 'T3a'), body = seed('read', 'T3b'), fail = seed('readfail', 'T3d');
  const kept = ['statusCode=200', 'status_code=200', 'coupon_code=SAVE10', 'country_code=CN',
    'sortKey=name', 'sort_key=name', 'sessionCount=3', 'session_count=3', 'keep=1', 'design=ok',
    'author=alice', 'monkey=business', 'hasSecret=true', 'tokenCount=3', 'tokenType=opaque',
    'tokenExpiry=2026-12-05T00:00:00Z', 'secretCount=0', 'secretDetected=false', 'cookieCount=2',
    'authStatus=ok', 'sessionExpiresAt=2026-12-05T00:00:00Z'];
  let reads = 0;
  const f = fixture(context, {
    bridgeOptions: {
      rowHref: n => url(`/note/${n}`, `${card}-${n}`),
      readText: `body token=${body} ${kept.join(' ')}`,
      onRead: () => (++reads === 2
        ? Object.assign(new Error(`read blocked at ${url('/detail/2', fail)}`), {
          code: 'ACTION_FAILED', status: 409, details: { authorization: `Bearer ${fail}` }
        })
        : null)
    }
  });
  const digest = await run(f, { steps: readSteps(3) });
  // The injected read failure makes the run partial; redaction does not change that outcome.
  assert.equal(digest.ok, false);
  assert.equal(digest.partial, true);
  assert.ok(digest.errors.every(item => typeof item.code === 'string'));
  scan(digest, [card, body, fail]);
  const artifact = JSON.parse(readFileSync(digest.artifact, 'utf8'));
  scan(artifact, [card, body, fail]);
  // Cards keep index/missing/valid; title/href are data.
  assert.equal(digest.cards.length, 3);
  assert.ok(digest.cards.every(item => Number.isInteger(item.index) && item.valid === true));
  // Reads keep index/ok/code; the snippet is redacted before it is bounded.
  assert.equal(digest.reads.length, 3);
  assert.ok(digest.reads.every(item => Number.isInteger(item.index) && typeof item.ok === 'boolean'));
  assert.ok(digest.reads.every(item => item.snippet.length <= 1201));
  assert.match(digest.reads[0].snippet, /token=redacted/);
  for (const item of kept) {
    assert.ok(digest.reads[0].snippet.includes(item), `${item} was over-redacted in the snippet`);
    assert.ok(readFileSync(digest.artifact, 'utf8').includes(item), `${item} was over-redacted in the artifact`);
  }
  assert.equal(digest.counts.extracted, 3);
  assert.equal(digest.counts.opened, 4); // the feed plus three detail opens
  assert.equal(digest.counts.read, 2); // the second read failed
  // AC-19: the artifact keeps every key and array length; only string values change.
  assert.deepEqual(Object.keys(artifact).sort(), [
    'artifact', 'budget', 'budgetMs', 'cards', 'challenge', 'cooldownUntil', 'counts',
    'detailNavigations', 'elapsedMs', 'errors', 'finishedAt', 'name', 'navigations',
    'navigationsPerMinute', 'ok', 'partial', 'peakTabs', 'phases', 'profile', 'reads', 'reason',
    'reasons', 'runId', 'steps'
  ].sort());
  assert.deepEqual([artifact.cards.length, artifact.steps.length, artifact.phases.length], [3, 3, 3]);
  const batch = artifact.steps.find(step => step.name === 'open_batch-3').result;
  assert.equal(batch.sessions.length, 3);
  assert.deepEqual(Object.keys(batch.sessions[0]).sort(),
    ['elapsedMs', 'id', 'index', 'ok', 'read', 'url'].sort());
});

test('AC-11: batch open and close failures keep their code and redact URL tokens', async context => {
  const openToken = seed('ob', 'T3e'), closeToken = seed('cl', 'T3h');
  let detailId;
  const f = fixture(context, {
    bridgeOptions: {
      onOpen: (args, id) => {
        if (/note\/2/.test(args.url))
          return Object.assign(new Error(`open blocked at ${url('/note/2', openToken)}`), { code: 'ACTION_FAILED', status: 409 });
        if (!/explore/.test(args.url)) detailId = id;
        return null;
      },
      onClose: id => (id === detailId ? new Error(`close blocked at ${url('/detail/x', closeToken)}`) : { mode: 'closed' })
    }
  });
  const digest = await run(f, { steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: [url('/note/1'), url('/note/2')], batchSize: 2, referrer: url('/explore'), as: 'opened' },
    { type: 'close_batch', from: '$opened' }
  ] });
  const openError = digest.errors.find(item => item.type === 'open_batch' && !item.phase);
  assert.ok(openError, JSON.stringify(digest.errors));
  assert.equal(openError.code, 'ACTION_FAILED');
  assert.ok(openError.failures.every(item => item.code === 'ACTION_FAILED'));
  // Phase errors mirror the step error and stay redacted too.
  assert.ok(digest.phases.find(item => item.type === 'open_batch').errors.length > 0);
  const closeFailure = digest.errors.flatMap(item => item.failures || []).find(item => /close blocked/.test(item.error || ''));
  assert.ok(closeFailure, JSON.stringify(digest.errors));
  assert.equal(closeFailure.code, 'ACTION_FAILED');
  assert.ok(!JSON.stringify(digest).includes(openToken));
  assert.ok(!JSON.stringify(digest).includes(closeToken));
  assert.ok(!readFileSync(digest.artifact, 'utf8').includes(closeToken));
});

test('AC-12: the artifact redacts read bodies, keeps protocol codes, and a details.code is data', async context => {
  const readToken = seed('artr', 'T3l'), openToken = seed('dc', 'T3n');
  // Run 1: every open succeeds, so the artifact carries a real bounded read body.
  const reading = fixture(context, {
    bridgeOptions: { rowHref: n => url(`/note/${n}`, `${readToken}-${n}`), readText: `keep=this body token=${readToken}` }
  });
  const artifact = JSON.parse(readFileSync((await run(reading, { steps: readSteps(1, { maxChars: 2000 }) })).artifact, 'utf8'));
  scan(artifact, [readToken]);
  const result = artifact.steps.find(step => step.type === 'open_batch').result;
  // The body is redacted then re-bound to its original length, so the placeholder itself may
  // be cut (`token=redacte`); what must never survive is the seed or a half-token prefix.
  assert.match(result.sessions[0].read.text, /token=redact/);
  assert.match(result.sessions[0].read.text, /keep=this/);
  for (const key of ['index', 'id', 'ok', 'url', 'read']) assert.ok(key in result.sessions[0], key);
  for (const key of ['title', 'url', 'text', 'readyState', 'truncated']) assert.ok(key in result.sessions[0].read, key);

  // Run 2: a failing `open` keeps the producer's full envelope (code, hasSecret, details), where
  // the two `code` meanings meet; the envelope code survives, the details.code is data.
  const failing = fixture(context, {
    bridgeOptions: { onOpen: () => Object.assign(new Error(`open blocked at ${url('/explore', openToken)}`), {
      code: 'ACTION_FAILED', hasSecret: true,
      details: { token: openToken, nested: { access_token: openToken }, authorization: `Bearer ${openToken}`, code: openToken, note: 'ok' }
    }) }
  });
  const failed = await run(failing, { steps: [{ type: 'open', url: url('/explore'), as: 'feed' }] });
  const stored = JSON.parse(readFileSync(failed.artifact, 'utf8'));
  scan(stored, [openToken]);
  const envelope = stored.errors.find(item => item.type === 'open');
  assert.deepEqual([envelope.code, envelope.hasSecret, envelope.details.code], ['ACTION_FAILED', true, 'redacted']);
  assert.equal(envelope.details.token, 'redacted');
  assert.equal(envelope.details.nested.access_token, 'redacted');
  assert.equal(envelope.details.authorization, 'redacted');
  assert.equal(envelope.details.note, 'ok');
  assert.equal(stored.steps.find(item => item.name === 'feed').code, 'ACTION_FAILED');
});

test('RES4 + AC-15: store.read redacts a hand-written artifact without touching it, and truncation follows redaction', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-runs-legacy-'));
  try {
    const store = createRunStore({ stateDir });
    const runId = 'c'.repeat(36);
    const value = seed('legacy', 'T3o');
    const legacy = {
      ok: false, partial: true, name: 'legacy', code: 'ACTION_FAILED', hasSecret: true,
      errors: [{ step: 1, type: 'open_batch', code: 'ACTION_FAILED', error: `failed at ${url('/x', value)}` }],
      cards: [{ index: 0, title: `card token=${value}`, href: url('/note/1', value), missing: [], valid: true }],
      reads: [{ index: 0, title: `token=${value}`, url: url('/d', value), snippet: `token=${value}`, ok: true }],
      steps: [{ index: 1, type: 'open_batch', name: 'b', ok: false, result: {
        ok: false, code: 'ACTION_FAILED',
        sessions: [{ index: 0, id: 'd'.repeat(36), ok: true, url: url('/d', value),
          read: { title: `token=${value}`, url: url('/d', value), text: `token=${value}`, truncated: false } }],
        failures: [{ session: 'e'.repeat(36), error: `close at ${url('/c', value)}`, code: 'ACTION_FAILED' }]
      } }]
    };
    const path = join(stateDir, 'runs', `${runId}.json`);
    mkdirSync(join(stateDir, 'runs'), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(legacy, null, 2), { mode: 0o600 });
    const before = readFileSync(path, 'utf8');
    const read = store.read(runId);
    assert.ok(read, 'the legacy artifact is readable');
    scan(read, [value]);
    for (const text of [read.cards[0].title, read.reads[0].title, read.reads[0].snippet,
      read.steps[0].result.sessions[0].read.text]) assert.match(text, /token=redacted/);
    // Protocol fields are untouched.
    assert.deepEqual([read.code, read.hasSecret, read.errors[0].code, read.steps[0].result.failures[0].code],
      ['ACTION_FAILED', true, 'ACTION_FAILED', 'ACTION_FAILED']);
    // Reading is a view: the file on disk keeps its original bytes.
    assert.equal(readFileSync(path, 'utf8'), before);

    // AC-15: a 600-char error and a 2040-char URL are redacted before they are cut.
    const token = seed('trunc', 'T3p');
    const message = `${'a'.repeat(450)} token=${token} ${'b'.repeat(200)}`;
    const long = `https://fixture.test/x?note=${'a'.repeat(2000)}&access_token=${token}`;
    const written = JSON.parse(readFileSync(store.write('f'.repeat(36), { ok: false,
      reads: [{ index: 0, url: long, snippet: '', ok: true }],
      errors: [{ step: 1, code: 'ACTION_FAILED', error: message }] }), 'utf8'));
    assert.equal(written.errors[0].error.length, 500);
    assert.ok(!written.errors[0].error.includes(token));
    assert.equal(written.errors[0].code, 'ACTION_FAILED');
    assert.match(written.reads[0].url, /access_token=redacted/);
    assert.ok(!written.reads[0].url.includes(token));
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test('C2: two concurrent workflows write separate artifacts, each without the other seed', async context => {
  const first = seed('c2a', 'T3u'), second = seed('c2b', 'T3v');
  const make = (token) => fixture(context, { bridgeOptions: {
    rowHref: n => url(`/note/${n}`, `${token}-${n}`), readText: `body token=${token}` } });
  const [a, b] = await Promise.all([run(make(first), { steps: readSteps(2) }), run(make(second), { steps: readSteps(2) })]);
  assert.notEqual(a.runId, b.runId);
  const artA = readFileSync(a.artifact, 'utf8'), artB = readFileSync(b.artifact, 'utf8');
  assert.ok(!artA.includes(first) && !artB.includes(second));
  // No cross-write: each artifact contains only its own (redacted) run.
  assert.ok(artA.includes(a.runId) && artB.includes(b.runId));
  assert.ok(!artA.includes(b.runId) && !artB.includes(a.runId));
});

// B1: the digest error envelope has the S4 schema. A producer `details`/`hasSecret` must not
// widen it: the digest drops `details` and keeps the producer's `hasSecret` and `code`, while
// the artifact keeps the same envelope with `details` data-mode.
test('B1: digest errors keep code/hasSecret but never add details; the artifact keeps details redacted', async context => {
  const token = seed('b1', 'T3x');
  const f = fixture(context, {
    bridgeOptions: { onOpen: () => Object.assign(new Error(`open blocked at ${url('/explore', token)}`), {
      code: 'ACTION_FAILED', hasSecret: true,
      details: { token, nested: { access_token: token }, code: token, note: 'ok' }
    }) }
  });
  const digest = await run(f, { steps: [{ type: 'open', url: url('/explore'), as: 'feed' }] });
  scan(digest, [token]);
  const error = digest.errors.find(item => item.type === 'open');
  assert.deepEqual(Object.keys(error).sort(), ['code', 'error', 'hasSecret', 'step', 'type']);
  assert.deepEqual([error.code, error.hasSecret], ['ACTION_FAILED', true]);
  // A phase error list is the same digest schema.
  for (const phase of digest.phases) for (const item of phase.errors || [])
    assert.equal(Object.hasOwn(item, 'details'), false);
  // The artifact is the full envelope: `details` survives with its sensitive values redacted.
  const stored = JSON.parse(readFileSync(digest.artifact, 'utf8'));
  scan(stored, [token]);
  const envelope = stored.errors.find(item => item.type === 'open');
  assert.equal(envelope.details.code, 'redacted');
  assert.equal(envelope.details.token, 'redacted');
  assert.equal(envelope.details.nested.access_token, 'redacted');
  assert.equal(envelope.details.note, 'ok');
  assert.deepEqual([envelope.code, envelope.hasSecret], ['ACTION_FAILED', true]);

  // `workflow_status` after a restart reads the artifact from disk, so it must apply the same
  // digest view: the artifact keeps `details`, the status reply is a digest and must not.
  const reopened = createWorkflow({
    workspace: f.workspace, safety: f.safety, stateDir: f.stateDir,
    now: f.now, ownerForRun: () => owner
  });
  const status = reopened.status(digest.runId);
  assert.equal(status.state, 'done');
  scan(status, [token]);
  const readBack = status.errors.find(item => item.type === 'open');
  assert.deepEqual(Object.keys(readBack).sort(), ['code', 'error', 'hasSecret', 'step', 'type']);
  assert.deepEqual([readBack.code, readBack.hasSecret], ['ACTION_FAILED', true]);
  for (const phase of status.phases) for (const item of phase.errors || [])
    assert.equal(Object.hasOwn(item, 'details'), false, 'status phases must not carry details');
});

// C3: the live digest is capped at three errors, but the artifact keeps every error the run
// recorded. Reading the artifact back for `workflow_status` must not re-apply that cap: a
// status call after a restart used to report three errors while the run had written four.
test('C3: workflow_status reads back every artifact error, still without details', async context => {
  const f = fixture(context);
  const runId = 'e'.repeat(36);
  const errors = [0, 1, 2, 3].map(index => ({
    step: index + 1, type: index === 3 ? 'read_batch' : 'open',
    code: index === 3 ? 'CHALLENGE' : 'ACTION_FAILED',
    hasSecret: index % 2 === 0,
    error: `failure ${index}`,
    details: { token: `tok-${index}`, nested: { access_token: `tok-${index}` } }
  }));
  f.workflow.store.write(runId, { ok: false, partial: true, reason: 'CHALLENGE', errors, phases: [] });
  const reopened = createWorkflow({
    workspace: f.workspace, safety: f.safety, stateDir: f.stateDir,
    now: f.now, ownerForRun: () => owner
  });
  const status = reopened.status(runId);
  assert.equal(status.state, 'done');
  assert.equal(status.errors.length, 4, 'the fourth error survives the read-back');
  for (const [index, error] of status.errors.entries()) {
    assert.equal(Object.hasOwn(error, 'details'), false, 'status errors never carry details');
    assert.equal(error.step, index + 1);
    assert.equal(error.error, `failure ${index}`);
    assert.equal(error.code, index === 3 ? 'CHALLENGE' : 'ACTION_FAILED');
    assert.equal(error.hasSecret, index % 2 === 0);
  }
  // The artifact on disk keeps its details in data-mode; only the status view drops them.
  const stored = JSON.parse(readFileSync(join(f.stateDir, 'runs', `${runId}.json`), 'utf8'));
  assert.equal(stored.errors.length, 4);
  assert.equal(stored.errors[3].details.token, 'redacted');
});

// B2: `readMany`'s top-level error is a producer error too. A guard message carrying the page
// URL must be redacted in the digest, not only in the artifact written later.
test('B2: a readMany top-level error with a URL token is redacted in the digest', async context => {
  const token = seed('b2', 'T3y');
  const f = fixture(context, { bridgeOptions: { rowHref: n => url(`/note/${n}`, `card-${n}`) } });
  const original = f.workspace.readMany;
  f.workspace.readMany = async (actor, args) => ({
    ok: false, count: args.sessions.length, concurrency: 1, elapsedMs: 1, errors: args.sessions.length,
    stopped: true, code: 'ACTION_FAILED',
    error: `read halted at ${url('/detail/x', token)}`,
    results: args.sessions.map((id, index) => ({
      index, session: id, ok: false, code: 'ACTION_FAILED', elapsedMs: 1,
      error: `item at ${url('/detail/y', token)}`
    }))
  });
  try {
    const digest = await run(f, { steps: [
      { type: 'open', url: url('/explore'), as: 'feed' },
      { type: 'extract', session: '$feed', root: 'section.card', limit: 1, fields, as: 'cards' },
      { type: 'open_batch', from: '$cards', field: 'href', batchSize: 1, referrer: url('/explore'), read: { maxChars: 200 } }
    ] });
    scan(digest, [token]);
    const readError = digest.errors.find(item => item.type === 'open_batch' && item.phase === 'read');
    assert.ok(readError, JSON.stringify(digest.errors));
    assert.match(readError.error, /xsec_token=redacted/);
    assert.ok(!readError.error.includes(token));
    assert.equal(readError.code, 'ACTION_FAILED');
    assert.ok(readError.failures.every(item => item.code === 'ACTION_FAILED' && !item.error.includes(token)));
  } finally { f.workspace.readMany = original; }
});

// B3: an unknown field is still key-aware. Extract fields are user-named, so `token`,
// `access_token` and `code` are data in cards/rows; an old artifact may also carry them on
// reads/errors/phases/root.
test('B3: sensitive keys in cards, rows and an old artifact are redacted by key, not only by value', async context => {
  const token = seed('b3', 'T3z');
  const customFields = {
    href: { selector: 'a.title', kind: 'attr', attribute: 'href' },
    token: { selector: '.t', kind: 'text' },
    access_token: { selector: '.t', kind: 'text' },
    code: { selector: '.t', kind: 'text' },
    title: { selector: 'a.title', kind: 'text' }
  };
  const f = fixture(context, { bridgeOptions: { rowHref: n => url(`/note/${n}`, `card-${n}`) } });
  const extract = f.workspace.perform;
  f.workspace.perform = async (actor, session, action, args, options) => {
    const result = await extract(actor, session, action, args, options);
    if (action !== 'extract') return result;
    return { ...result, rows: result.rows.map(row => ({ ...row, token, access_token: token, code: token })) };
  };
  try {
    const digest = await run(f, { steps: [
      { type: 'open', url: url('/explore'), as: 'feed' },
      { type: 'extract', session: '$feed', root: 'section.card', limit: 1, fields: customFields, as: 'cards' },
      { type: 'open_batch', from: '$cards', field: 'href', batchSize: 1, referrer: url('/explore') }
    ] });
    scan(digest, [token]);
    const card = digest.cards[0];
    assert.deepEqual([card.token, card.access_token, card.code], ['redacted', 'redacted', 'redacted']);
    assert.equal(card.valid, true);
    const artifact = JSON.parse(readFileSync(digest.artifact, 'utf8'));
    scan(artifact, [token]);
    const row = artifact.steps.find(step => step.type === 'extract').result.rows[0];
    assert.deepEqual([row.token, row.access_token, row.code], ['redacted', 'redacted', 'redacted']);
  } finally { f.workspace.perform = extract; }

  // Old artifact: unknown sensitive keys on the read side are redacted too, and `reads[].code`
  // stays a protocol field (§3.2.11) while its unknown sensitive keys do not.
  const { read } = readLegacy(context, 'a1'.repeat(18), {
    ok: true, token,
    cards: [{ index: 0, valid: true, token, access_token: token, code: token }],
    reads: [{ index: 0, ok: true, token, access_token: token, code: 'ACTION_FAILED' }],
    errors: [{ step: 1, type: 'open', code: 'ACTION_FAILED', token, access_token: token }],
    phases: [{ name: 'p', token, errors: [{ code: 'ACTION_FAILED', token, access_token: token }] }],
    steps: [{ index: 1, type: 'extract', ok: true, result: { rows: [{ index: 0, token, access_token: token }] } }]
  });
  assert.ok(read, 'the legacy artifact is readable');
  scan(read, [token]);
  assert.deepEqual([read.token, read.cards[0].token, read.cards[0].access_token, read.cards[0].code],
    ['redacted', 'redacted', 'redacted', 'redacted']);
  assert.deepEqual([read.reads[0].token, read.reads[0].access_token, read.reads[0].code],
    ['redacted', 'redacted', 'ACTION_FAILED']);
  assert.deepEqual([read.errors[0].token, read.errors[0].access_token], ['redacted', 'redacted']);
  assert.deepEqual([read.phases[0].token, read.phases[0].errors[0].token], ['redacted', 'redacted']);
  assert.deepEqual([read.steps[0].result.rows[0].token, read.steps[0].result.rows[0].access_token],
    ['redacted', 'redacted']);
});

// B4: a field named after an Object.prototype member must be copied as an ordinary own
// property — never invoked as a handler, never dropped, never mutating a prototype.
test('B4: prototype-named fields are safe in a live workflow and in an old artifact', async context => {
  const f = fixture(context, { bridgeOptions: { rowHref: n => url(`/note/${n}`, `card-${n}`) } });
  const extract = f.workspace.perform;
  f.workspace.perform = async (actor, session, action, args, options) => {
    const result = await extract(actor, session, action, args, options);
    if (action !== 'extract') return result;
    // These come from the page, not the workflow's field table, and must survive verbatim.
    return { ...result, rows: result.rows.map(row => ({
      ...row, toString: 'PAGE-TEXT', valueOf: 'PAGE-VALUE', hasOwnProperty: 'PAGE-OWN'
    })) };
  };
  try {
    const digest = await run(f, { steps: [
      { type: 'open', url: url('/explore'), as: 'feed' },
      { type: 'extract', session: '$feed', root: 'section.card', limit: 1, fields, as: 'cards' }
    ] });
    assert.equal(digest.ok, true, JSON.stringify(digest.errors));
    const card = digest.cards[0];
    assert.deepEqual([card.toString, card.valueOf, card.hasOwnProperty],
      ['PAGE-TEXT', 'PAGE-VALUE', 'PAGE-OWN']);
    assert.equal(Object.getPrototypeOf(card), Object.prototype);
    assert.equal(({}).polluted, undefined);
  } finally { f.workspace.perform = extract; }

  const seedValue = seed('b4', 'T3w');
  // A computed `__proto__` key is an own data property; a literal one would set the object's
  // prototype and never reach JSON, which is the bug this fixture has to exercise.
  const { read } = readLegacy(context, 'b4'.repeat(18), {
    ok: true,
    cards: [{ index: 0, valid: true, ['__proto__']: { polluted: 'YES' }, constructor: seedValue, toString: 'PAGE-TEXT' }],
    errors: [{ step: 1, code: 'ACTION_FAILED', valueOf: 'PAGE-VALUE', hasOwnProperty: 'PAGE-OWN' }]
  });
  // The whole artifact must stay readable: a prototype key may not throw out of the adapter.
  assert.ok(read, 'an artifact with prototype-named fields is readable');
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(read.cards[0]), Object.prototype);
  assert.ok(Object.hasOwn(read.cards[0], '__proto__'));
  assert.equal(read.cards[0].toString, 'PAGE-TEXT');
  assert.equal(read.errors[0].valueOf, 'PAGE-VALUE');
  assert.equal(read.errors[0].hasOwnProperty, 'PAGE-OWN');
});

// B5: the artifact read body is truncated first, then redacted, then re-bound to the truncated
// length. A short body may not grow, and a body at the budget may not exceed it. This stubs
// `readMany` to return a raw page body, because the real T2 `readMany` redacts and truncates
// before the workflow sees the text — the live path would never exercise `artifactText`.
test('B5: artifact read.text never grows past its truncated length', async context => {
  const f = fixture(context, { bridgeOptions: { rowHref: n => url(`/note/${n}`, `card-${n}`) } });
  const original = f.workspace.readMany;
  try {
    for (const [size, maxChars] of [[101, 200], [200, 200], [5000, 200]]) {
      // The space gives `token` a key boundary; glued to the filler it is one long identifier.
      const raw = `${'D'.repeat(size - 8)} token=a`;
      f.workspace.readMany = async (actor, args) => ({
        ok: true, count: args.sessions.length, concurrency: 1, elapsedMs: 1, errors: 0,
        results: args.sessions.map((id, index) => ({
          index, session: id, ok: true, elapsedMs: 1,
          title: 'T', url: url('/detail/x'), text: raw, readyState: 'complete', truncated: false
        }))
      });
      const digest = await run(f, { steps: readSteps(1, { maxChars }) });
      const stored = JSON.parse(readFileSync(digest.artifact, 'utf8'))
        .steps.find(step => step.type === 'open_batch').result.sessions[0].read.text;
      // 101/200 keep their raw length; 5000 is capped at maxChars. Never larger than either.
      assert.equal(stored.length, Math.min(size, maxChars), `${size}-char raw body became ${stored.length}`);
      assert.ok(!stored.includes('token=a'), `${size}-char body kept the raw token`);
    }
  } finally { f.workspace.readMany = original; }
});

// Hardening: `rawHrefs`/`_raws` are raw-URL isolation keys and must never leave the workflow,
// even when an old or hand-written artifact still carries them.
test('hardening: rawHrefs and _raws are dropped from an old artifact', context => {
  const token = seed('raw', 'T3q');
  const { read } = readLegacy(context, 'c5'.repeat(18), {
    ok: true, _raws: { x: token },
    cards: [{ index: 0, valid: true, rawHrefs: { href: url('/x', token) }, _raws: { x: token } }]
  });
  assert.ok(read);
  scan(read, [token]);
  assert.equal(Object.hasOwn(read, '_raws'), false);
  assert.equal(Object.hasOwn(read.cards[0], 'rawHrefs'), false);
  assert.equal(Object.hasOwn(read.cards[0], '_raws'), false);
});

// H1: a malformed old artifact may carry a non-string read.text/read.url. The schema for both
// is a string, so the whole value fails closed instead of being guessed as data: `redactDeep`
// only redacts sensitive keys and would leak a bare high-entropy value under `{ nested: ... }`.
// `null` and a missing key keep their missing semantics.
test('H1: non-string read.text and read.url fail closed in reads[] and in step sessions', context => {
  const top = seed('h1top', 'T3q'), step = seed('h1step', 'T3r'), normal = seed('h1str', 'T3s');
  const { read } = readLegacy(context, 'd5'.repeat(18), {
    ok: true,
    reads: [
      { index: 0, ok: true, text: { nested: top }, url: { nested: top } },
      { index: 1, ok: true, text: `token=${normal}`, url: url('/d', normal) },
      { index: 2, ok: true, text: null },
      { index: 3, ok: true }
    ],
    steps: [{ index: 1, type: 'open_batch', name: 'b', ok: true, result: { ok: true, sessions: [
      { index: 0, id: 'd'.repeat(36), ok: true, url: url('/d'),
        read: { title: 'T', url: { nested: step }, text: { nested: step }, truncated: false } }
    ] } }]
  });
  assert.ok(read, 'a malformed artifact with non-string read fields stays readable');
  scan(read, [top, step, normal]);
  // Whole value fails closed: no object shape survives to be guessed.
  assert.equal(read.reads[0].text, 'redacted');
  assert.equal(read.reads[0].url, 'redacted');
  assert.equal(read.steps[0].result.sessions[0].read.text, 'redacted');
  assert.equal(read.steps[0].result.sessions[0].read.url, 'redacted');
  // The normal string path is unchanged: redact, then keep the protocol fields.
  assert.match(read.reads[1].text, /token=redacted/);
  assert.match(read.reads[1].url, /^https:\/\/fixture\.test\/d\?xsec_token=redact/);
  // `null` and missing stay missing instead of becoming a redaction placeholder.
  assert.equal(read.reads[2].text, null);
  assert.equal(Object.hasOwn(read.reads[2], 'url'), false);
  assert.equal(Object.hasOwn(read.reads[3], 'text'), false);
  assert.equal(read.reads[2].ok, true);
  assert.equal(read.reads[3].index, 3);
});

// ---------------------------------------------------------------------------------------------
// C9-B: schema-adapter depth protection (plan §5 C9-B, AC-12). `project` now carries a depth
// and a cycle set, so a nested schema chain (`read.read…`) past `redactMaxDepth` fails closed
// to `redacted` instead of returning the original subtree or overflowing the stack. The
// semantics match `redactDeep` exactly: 12 wrappers keep the shape and redact the leaf fields;
// the 13th wrapper's value becomes the bare `redacted` string.
// ---------------------------------------------------------------------------------------------
// Build `{read: {read: … leaf}}` with `n` wrappers around the leaf.
const wrapRead = (leaf, n) => {
  let value = leaf;
  for (let index = 0; index < n; index += 1) value = { read: value };
  return value;
};
// Walk a `read` chain and report the number of hops and the final value, so an off-by-one is
// visible in the assertion message rather than hidden behind a deepEqual on the whole tree.
const readChain = value => {
  let node = value, hops = 0;
  while (node && typeof node === 'object' && Object.hasOwn(node, 'read')) {
    node = node.read;
    hops += 1;
  }
  return { hops, end: node };
};

test('AC-12: reads[] keeps 12 nested reads and redacts the leaf; the 13th read fails closed', context => {
  const leafToken = seed('depth', 'T3x');
  const leaf = { title: `t token=${leafToken}`, text: `body token=${leafToken}`, ok: true };
  const { read } = readLegacy(context, 'e5'.repeat(18), {
    ok: true, reads: [wrapRead(leaf, 12), wrapRead(leaf, 13)]
  });
  assert.ok(read, 'a deep artifact stays readable');
  scan(read, [leafToken]);

  const twelve = readChain(read.reads[0]);
  assert.equal(twelve.hops, 12);
  // Same shape as `redactDeep`: the structure survives and the leaf fields are redacted.
  assert.equal(twelve.end.text, 'redacted');
  assert.equal(twelve.end.title, 'redacted');
  assert.equal(twelve.end.ok, 'redacted');

  const thirteen = readChain(read.reads[1]);
  assert.equal(thirteen.hops, 13);
  // The 13th `read` value is the placeholder itself: no object survives past the cap.
  assert.equal(thirteen.end, 'redacted');
});

test('AC-12: 20 nested reads in reads[] no longer survive raw; the 13th read is redacted', context => {
  const leafToken = seed('depth20', 'T3y');
  const leaf = { title: `t token=${leafToken}`, text: `body token=${leafToken}`, ok: true };
  const { read } = readLegacy(context, 'f5'.repeat(18), { ok: true, reads: [wrapRead(leaf, 20)] });
  assert.ok(read);
  scan(read, [leafToken]);
  const chain = readChain(read.reads[0]);
  assert.equal(chain.hops, 13, 'the chain is cut at the 13th read');
  assert.equal(chain.end, 'redacted');
});

test('AC-12: a 20000-deep reads[] artifact reads as an object (no throw, no null) cut at layer 13', context => {
  const depth = 20000;
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-depth-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const runId = 'a5'.repeat(18);
  const path = join(stateDir, 'runs', `${runId}.json`);
  mkdirSync(join(stateDir, 'runs'), { recursive: true, mode: 0o700 });
  // Hand-write the JSON: building the same object in memory and stringifying it would itself
  // overflow the stack, and the point is that a hostile file on disk cannot crash the read.
  writeFileSync(path, `{"ok":true,"reads":[${'{"read":'.repeat(depth)}{"text":"LEAK-ME","ok":true}${'}'.repeat(depth)}]}`, { mode: 0o600 });
  let read;
  assert.doesNotThrow(() => { read = createRunStore({ stateDir }).read(runId); });
  assert.notEqual(read, null, 'a too-deep artifact is not silently dropped');
  assert.equal(typeof read, 'object');
  assert.ok(Array.isArray(read.reads));
  const chain = readChain(read.reads[0]);
  assert.equal(chain.hops, 13);
  assert.equal(chain.end, 'redacted');
  assert.ok(!JSON.stringify(read.reads[0]).includes('LEAK-ME'));
});

// A session item is itself a schema root at depth 0, so its `read` chain starts one layer in.
// The reference is `redactDeep` on the same session object: the adapter must produce exactly
// that shape, which is what "same as redactDeep" means for a nested session.
test('AC-12: steps[].result.sessions[].read chain matches redactDeep item for item', context => {
  const leafToken = seed('depthstep', 'T3z');
  const leaf = { title: `t token=${leafToken}`, text: `body token=${leafToken}`, ok: true };
  const session = (n) => ({ index: 0, id: 'd'.repeat(36), ok: true, read: wrapRead(leaf, n) });
  const input = [session(11), session(12), session(20)];
  const { read } = readLegacy(context, 'b5'.repeat(18), {
    ok: true,
    steps: [{ index: 1, type: 'open_batch', name: 'b', ok: true, result: { ok: true, sessions: input } }]
  });
  assert.ok(read);
  scan(read, [leafToken]);
  const stored = read.steps[0].result.sessions;
  for (let index = 0; index < input.length; index += 1) {
    assert.deepEqual(stored[index], redactDeep(input[index]), `session ${index} diverges from redactDeep`);
  }
  // The boundary is concrete: 11 wrappers keep the leaf shape with redacted fields, 12 cut.
  const eleven = readChain(stored[0].read);
  assert.deepEqual([eleven.hops, eleven.end.text, eleven.end.ok], [11, 'redacted', 'redacted']);
  const twelve = readChain(stored[1].read);
  assert.deepEqual([twelve.hops, twelve.end], [12, 'redacted']);
  const twenty = readChain(stored[2].read);
  assert.deepEqual([twenty.hops, twenty.end], [12, 'redacted']);
});

test('AC-12: the same object in two sibling positions is kept, not mistaken for a cycle', context => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-depth-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createRunStore({ stateDir });
  const shared = { index: 0, title: 'shared card', missing: [], valid: true };
  const read = store.read((() => {
    const runId = 'c5'.repeat(18);
    store.write(runId, { ok: true, cards: [shared, shared], reads: [shared, shared] });
    return runId;
  })());
  assert.ok(read);
  // `seen` adds on entry and deletes before returning, so both siblings are projected in full.
  assert.deepEqual(read.cards.map(card => card.title), ['shared card', 'shared card']);
  assert.deepEqual(read.reads.map(item => item.title), ['shared card', 'shared card']);
});

test('AC-12: a true cycle inside an artifact fails closed to redacted', context => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-depth-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createRunStore({ stateDir });
  const runId = 'd5'.repeat(18);
  const cycle = { title: 'cyclic', text: 'LEAK-ME', ok: true };
  cycle.read = cycle;
  assert.doesNotThrow(() => store.write(runId, { ok: true, reads: [cycle] }));
  const read = store.read(runId);
  assert.ok(read);
  assert.equal(read.reads[0].title, 'cyclic');
  assert.equal(read.reads[0].read, 'redacted');
});

test('AC-12: a deep artifact is idempotent through write and read', context => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-depth-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createRunStore({ stateDir });
  const runId = 'e6'.repeat(18);
  const leaf = { title: 't', text: 'body', ok: true };
  const value = { ok: true, reads: [wrapRead(leaf, 20), wrapRead(leaf, 12)] };
  store.write(runId, value);
  const written = JSON.parse(readFileSync(join(stateDir, 'runs', `${runId}.json`), 'utf8'));
  const reread = store.read(runId);
  // The write already redacted; a read must return the same shape rather than cutting again.
  assert.deepEqual(reread, written);
  assert.deepEqual(readChain(reread.reads[0]), { hops: 13, end: 'redacted' });
  assert.equal(readChain(reread.reads[1]).end.text, 'redacted');
});

// ---------------------------------------------------------------------------------------------
// T2 (P0-2): a completed run keeps its digest in memory only while it is one of the newest
// `retainedRunLimit` entries. Older runs are dropped from the in-memory map and `status()` reads
// the artifact back from `runs/`, which must return the same digest surface (no `details`, no
// step bodies). A `running` entry is never evicted.
// ---------------------------------------------------------------------------------------------
// The store is the seam that shows which branch answered: `status()` only calls `read()` for a
// run it no longer holds in memory.
const countingStore = stateDir => {
  const inner = createRunStore({ stateDir });
  const store = {
    reads: [], inner,
    write: (runId, value) => inner.write(runId, value),
    read(runId) { store.reads.push(runId); return inner.read(runId); },
    list: () => inner.list(), clear: () => inner.clear(), prune: () => inner.prune()
  };
  return store;
};
// Three plain opens per run: enough to make a digest with phases and counts, small enough that
// 200 of them stay well inside the run budget.
const openSteps = tag => ['a', 'b', 'c'].map(part => ({ type: 'open', url: url(`/${tag}/${part}`) }));
// The digest surface a caller can depend on (docs/reference.md "Workflow digests and run
// artifacts"). `finishedAt`/`name`/`profile`/`steps` are artifact-only and must never appear in
// a status reply.
const digestSurface = value => ({
  ok: value.ok, partial: value.partial, reason: value.reason, reasons: value.reasons,
  counts: value.counts, phases: value.phases, errors: value.errors,
  navigations: value.navigations, peakTabs: value.peakTabs, challenge: value.challenge
});

test('T2: only the newest 20 completed runs stay in memory, older ones read back from disk', async context => {
  let store;
  const f = fixture(context, { storeFor: stateDir => (store = countingStore(stateDir)) });
  assert.equal(retainedRunLimit, 20);
  const digests = [];
  for (let index = 0; index < 25; index += 1) {
    // Refill the pacing bucket between runs so every run completes instead of failing
    // RATE_LIMITED; the virtual clock is the only thing that moves.
    f.advance(60_000);
    digests.push(await run(f, { steps: openSteps(`retain-${index}`) }));
    assert.equal(digests[index].ok, true, JSON.stringify(digests[index].errors));
  }
  // Writing a run never reads it back: every artifact came from the completion path.
  assert.deepEqual(store.reads, []);
  assert.ok(digests.every(digest => digest.artifact && readFileSync(digest.artifact, 'utf8').includes(digest.runId)));

  // The five oldest are gone from memory, in completion order.
  for (const digest of digests.slice(0, 5)) {
    assert.equal(f.workflow.status(digest.runId).state, 'done');
  }
  assert.deepEqual(store.reads, digests.slice(0, 5).map(digest => digest.runId));
  // The newest twenty still answer from memory: no additional read.
  for (const digest of digests.slice(5)) assert.equal(f.workflow.status(digest.runId).state, 'done');
  assert.equal(store.reads.length, 5);

  // AC2.2/AC2.3: the read-back digest is the same surface as the live one, and never carries
  // step bodies.
  for (const digest of digests) {
    const status = f.workflow.status(digest.runId);
    assert.deepEqual(digestSurface(status), digestSurface(digest), `run ${digest.runId} diverged after read-back`);
    assert.equal(status.state, 'done');
    assert.equal(Object.hasOwn(status, 'steps'), false);
    for (const item of status.errors) assert.equal(Object.hasOwn(item, 'details'), false);
    for (const phase of status.phases) for (const item of phase.errors || [])
      assert.equal(Object.hasOwn(item, 'details'), false);
  }
});

test('T2: an evicted run whose artifact is gone returns the existing NOT_FOUND reply', async context => {
  let store;
  const f = fixture(context, { storeFor: stateDir => (store = countingStore(stateDir)) });
  const digests = [];
  for (let index = 0; index < 21; index += 1) {
    f.advance(60_000);
    digests.push(await run(f, { steps: openSteps(`gone-${index}`) }));
  }
  const evicted = digests[0];
  assert.equal(f.workflow.status(evicted.runId).state, 'done');
  assert.deepEqual(store.reads, [evicted.runId]);
  rmSync(evicted.artifact, { force: true });
  const status = f.workflow.status(evicted.runId);
  assert.deepEqual(status, {
    ok: false, error: `Unknown workflow run: ${evicted.runId}`, code: 'NOT_FOUND'
  });
  // A malformed id reaches the store, which rejects it before touching the filesystem.
  assert.equal(f.workflow.status('not-a-uuid').code, 'NOT_FOUND');
  assert.equal(store.inner.read('not-a-uuid'), null);
  // A retained run is unaffected by its neighbour's missing artifact.
  assert.equal(f.workflow.status(digests[20].runId).state, 'done');
});

test('T2: 3 running runs plus 20 done runs evict only done entries', async context => {
  const held = new Set();
  let entered = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // Each run gets its own owner, so a later `new_round` open cannot supersede (and try to
  // close) a tab a held run is still waiting on.
  const f = fixture(context, {
    ownerForRun: runId => runId.replaceAll('-', '').slice(0, 32),
    bridgeOptions: {
      onOpen: (args, id) => { if (/\/hold\//.test(args.url)) held.add(id); return null; },
      onClose: async id => {
        if (!held.has(id)) return { mode: 'closed' };
        entered += 1;
        await gate;
        return { mode: 'closed' };
      }
    }
  });
  const running = [];
  for (const part of ['1', '2', '3']) {
    const started = await f.workflow.run({
      name: `hold-${part}`, async: true, budgetMs: 120000,
      safety: { profile: 'fast', allowFast: true },
      steps: [{ type: 'open', url: url(`/hold/${part}`) }]
    });
    assert.equal(started.state, 'running');
    running.push(started.runId);
  }
  while (entered < 3) await new Promise(resolve => setImmediate(resolve));

  const done = [];
  for (let index = 0; index < 25; index += 1) {
    f.advance(60_000);
    done.push(await run(f, { steps: openSteps(`mixed-${index}`) }));
  }
  // The three running runs are still in memory: `status()` answers `running` without a read.
  for (const runId of running) {
    const status = f.workflow.status(runId);
    assert.equal(status.state, 'running');
    assert.equal(status.runId, runId);
  }
  // Eviction happened on the done entries only: the five oldest completed runs read back.
  for (const digest of done.slice(0, 5)) assert.equal(f.workflow.status(digest.runId).state, 'done');
  for (const digest of done.slice(5)) assert.equal(f.workflow.status(digest.runId).state, 'done');

  release();
  for (const runId of running) {
    const status = await settle(f, runId);
    assert.equal(status.state, 'done');
    assert.equal(status.runId, runId);
  }
  // The running runs became the newest completed entries; the oldest five are still the
  // `done[0..4]` artifacts read from disk.
  for (const digest of done.slice(0, 5)) assert.equal(f.workflow.status(digest.runId).state, 'done');
});

// AC2.1: 200 completed runs must not grow the heap by more than 1 MB past the twentieth. The
// digests are retained in memory for twenty runs, so a leak shows up as a monotonic climb. GC is
// forced through V8's own flag so the test does not need `--expose-gc` on the runner.
const forceGc = () => {
  v8.setFlagsFromString('--expose-gc');
  vm.runInNewContext('gc')();
  vm.runInNewContext('gc')();
};
const heapUsed = () => { forceGc(); return process.memoryUsage().heapUsed; };

test('T2: 200 completed runs grow the heap by at most 1 MB past the twentieth', async context => {
  const f = fixture(context);
  let afterTwenty = 0, afterTwoHundred = 0;
  for (let index = 0; index < 200; index += 1) {
    f.advance(60_000);
    const digest = await run(f, { steps: openSteps(`heap-${index}`) });
    assert.equal(digest.ok, true, JSON.stringify(digest.errors));
    // The fake bridge keeps every call it served for assertions elsewhere; that log is test
    // bookkeeping, not workflow retention, so clear it before measuring the heap.
    f.bridge.calls.length = 0;
    if (index === 19) afterTwenty = heapUsed();
  }
  afterTwoHundred = heapUsed();
  const growth = afterTwoHundred - afterTwenty;
  assert.ok(growth <= 1024 * 1024,
    `heap grew ${growth} bytes between run 20 and run 200 (limit 1 MB)`);
  // The first run is still answerable, from disk, with the same surface as its live digest.
  const first = f.workflow.status(f.workflow.store.list().at(-1).runId);
  assert.equal(first.state, 'done');
});

test('T2: eviction leaves artifact write timing alone and keeps raw hrefs out of the artifact', async context => {
  const token = seed('retain', 'T3z');
  let store;
  const f = fixture(context, {
    storeFor: stateDir => (store = countingStore(stateDir)),
    bridgeOptions: { rowHref: n => url(`/note/${n}`, `${token}-${n}`) }
  });
  const steps = index => [
    { type: 'open', url: url(`/explore/${index}`), as: 'feed' },
    { type: 'extract', session: '$feed', root: 'section.card', limit: 2, fields, as: 'cards' },
    { type: 'open_batch', from: '$cards', field: 'href', batchSize: 2, referrer: url(`/explore/${index}`), read: { maxChars: 200 } }
  ];
  const digests = [];
  for (let index = 0; index < 21; index += 1) {
    f.advance(60_000);
    digests.push(await run(f, { steps: steps(index) }));
    // The artifact is written when the run completes, before any later run can evict it.
    assert.ok(digests[index].artifact, `run ${index} wrote no artifact`);
    assert.ok(readFileSync(digests[index].artifact, 'utf8').includes(digests[index].runId));
  }
  const evicted = digests[0];
  // Live digest: cards are redacted, the host-only raw hrefs never enter the digest.
  scan(evicted, [token]);
  assert.equal(Object.hasOwn(evicted.cards[0], 'rawHrefs'), false);
  // Read back after eviction: the same redaction, still no raw hrefs and no step bodies.
  const status = f.workflow.status(evicted.runId);
  assert.equal(status.state, 'done');
  assert.deepEqual(store.reads, [evicted.runId]);
  scan(status, [token]);
  assert.equal(Object.hasOwn(status.cards[0], 'rawHrefs'), false);
  assert.equal(Object.hasOwn(status, 'steps'), false);
  // The artifact on disk never carried the raw value either.
  scan(JSON.parse(readFileSync(evicted.artifact, 'utf8')), [token]);
});
