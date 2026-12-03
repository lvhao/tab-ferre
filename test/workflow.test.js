import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSafety } from '../src/safety.js';
import { createWorkflow, normalizeWorkflow, createRunStore, runRetentionMs } from '../src/workflow.js';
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
function fakeBridge({ onOpen, onRead, onExtract } = {}) {
  const calls = [], pages = new Map();
  return {
    ws: {}, calls, pages,
    async call(id, action, args = {}) {
      calls.push({ id, action, args });
      if (action === 'open') {
        if (onOpen?.(args)) throw onOpen(args);
        pages.set(id, { url: args.url, scrolls: 0, rows: [] });
        return { mode: 'agent', windowId: 1 };
      }
      if (action === 'extract') {
        const page = pages.get(id);
        if (onExtract?.(id, args, page)) throw onExtract(id, args, page);
        const rows = Array.from({ length: args.limit || 50 }, (_, index) => {
          const n = index + 1 + page.scrolls * 50;
          return {
            index, title: `Note ${n}`, href: url(`/note/${n}?xsec_token=redacted`),
            author: `Author ${n}`, missing: [], valid: true,
            rawHrefs: { href: url(`/note/${n}`, `tok-${n}`) }
          };
        });
        return { ok: true, count: rows.length, rows, elapsedMs: 5, truncated: false };
      }
      if (action === 'scroll') { pages.get(id).scrolls++; return { ok: true }; }
      if (action === 'read') {
        if (onRead?.(id, args)) throw onRead(id, args);
        return {
          title: `Detail ${id.slice(0, 6)}`, url: url(`/detail/${id.slice(0, 6)}`, 'secret-123'),
          text: 'A'.repeat(5000), readyState: 'complete', truncated: true
        };
      }
      if (action === 'close') return { mode: 'closed' };
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      return { ok: true };
    }
  };
}

function fixture(context, { bridgeOptions = {}, env = {}, signal = null, onSleep } = {}) {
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
    workspace, safety, stateDir, now: () => current, signal, ownerForRun: () => owner,
    sleep: async (ms, options) => {
      if (options?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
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

test('normalizeWorkflow rejects illegal types, variables, oversized steps and fields', () => {
  const base = { name: 'fixture', steps: feedSteps('section.card') };
  assert.doesNotMatch(normalizeWorkflow(base).steps[0].type, /open_batch/);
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
  assert.equal(digest.cards.length, 50);
  assert.equal(digest.reads.length, 0);
  assert.ok(digest.budget.maxNavigations >= 51);
  assert.ok(digest.phases.find(phase => phase.name === 'cards').count === 50);
  assert.equal(f.bridge.calls.filter(call => call.action === 'read').length, 0);
  assert.equal(f.archive.all().filter(item => item.mode !== 'closed').length, 0);
  assert.ok(digest.artifact && readFileSync(digest.artifact, 'utf8').includes('"cards"'));
});

test('G fixture: one call extracts 50 links, reads and closes seven batches of nine', async context => {
  const f = fixture(context);
  const definition = { name: 'g-fixture', budgetMs: 120000, safety: { profile: 'fast', allowFast: true }, steps: [
    ...feedSteps('section.card'),
    { type: 'open_batch', from: '$cards', field: 'href', batchSize: 9, referrer: url('/explore'), read: { maxChars: 1200 }, as: 'reads' }
  ] };
  const digest = await f.workflow.run(definition);
  assert.equal(digest.ok, true, JSON.stringify(digest.errors));
  assert.equal(digest.counts.extracted, 50);
  assert.equal(digest.counts.opened, 51);
  assert.equal(digest.counts.read, 50);
  assert.equal(digest.counts.closed, 50);
  assert.equal(digest.navigations, 51);
  assert.equal(digest.peakTabs, 10);
  assert.equal(digest.partial, false);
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

test('a budget exhausted before a step returns partial with a reason and closes its tabs', async context => {
  let f;
  f = fixture(context, {
    onSleep: () => f.advance(2000)
  });
  const digest = await run(f, { budgetMs: 1000, steps: [
    { type: 'open', url: url('/explore'), as: 'feed' },
    { type: 'open_batch', urls: Array.from({ length: 9 }, (_, i) => url(`/note/${i}`)), batchSize: 9, referrer: url('/explore') }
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
