#!/usr/bin/env node
// Local fixture benchmark for the C8 acceptance shapes (R1 cards-only and G full-detail).
//
// It never touches the network or a real Chrome. The workflow engine, safety governor,
// workspace scheduling and digest accounting are the production modules; only the extension
// side is replaced by an in-memory bridge that answers open/read/extract/scroll/close after a
// configurable simulated page latency. Timings therefore measure scheduling, pacing, batching
// and digest cost, not real-site latency.
//
// Usage: node scripts/bench.js [r1|g|all] [--cards N] [--json] [--keep-state]
//        [--profile safe|balanced|fast]
//
// R1 defaults to the safe profile (one feed tab). G defaults to fast + allowFast because the
// fixture opens 50 details and the safe profile would spend ~8 minutes waiting for tokens;
// no site is contacted, so the fixture does not carry the real-site risk the approval rule
// exists for.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createSafety } from '../src/safety.js';
import { createRunStore, createWorkflow } from '../src/workflow.js';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const FEED = 'https://fixture.test/explore';
const latency = { open: 200, extract: 40, scroll: 50, read: 250, close: 60 };
const fields = {
  title: { selector: 'a.title', kind: 'text', maxChars: 300 },
  href: { selector: 'a.title', kind: 'attr', attribute: 'href' },
  author: { selector: '.author', kind: 'text' },
  likes: { selector: '.likes', kind: 'text' },
  comments: { selector: '.comments', kind: 'text' }
};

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

// The fixture feed reveals cards as the page scrolls, the way a virtual list does. With 50
// cards: 30 on the first screen, 40 after one scroll, all 50 after the second.
function revealAt(cards, scrolls) {
  if (scrolls <= 0) return Math.min(30, cards);
  if (scrolls === 1) return Math.min(cards, Math.max(Math.min(30, cards), 40));
  return cards;
}

function fakeBridge({ cards }) {
  const calls = [], pages = new Map();
  return {
    ws: {},
    calls,
    pages,
    async call(id, action, args = {}, options = {}) {
      calls.push({ id, action, args });
      const abort = () => {
        if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'STOPPED' });
      };
      if (action === 'open') {
        abort();
        await delay(latency.open);
        const feed = /\/explore(?:\?|$)/.test(args.url);
        const index = pages.size + 1;
        pages.set(id, { url: args.url, feed, scrolls: 0, index });
        return { mode: 'agent', windowId: 1, keepLive: Boolean(args.keepLive) };
      }
      if (action === 'extract') {
        abort();
        await delay(latency.extract);
        const page = pages.get(id);
        if (!page) throw new Error('Unknown page');
        if (!page.feed) return { ok: true, count: 0, rows: [], truncated: false, elapsedMs: 0 };
        const visible = revealAt(cards, page.scrolls);
        const limit = Math.min(args.limit ?? 100, visible);
        const rows = Array.from({ length: limit }, (_, index) => {
          const n = index + 1;
          return {
            index, title: `Note ${n}`,
            href: `https://fixture.test/note/${n}?xsec_token=redacted`,
            author: `Author ${n}`, likes: `${n}00`, comments: `${n}`,
            missing: [], valid: true,
            // Internal-only raw sibling, exactly like the extension contract: the host strips
            // it before any client sees the rows and keeps it for a workflow's detail opens.
            rawHrefs: { href: `https://fixture.test/note/${n}?xsec_token=tok-${n}` }
          };
        });
        return { ok: true, count: rows.length, rows, truncated: visible > limit, elapsedMs: latency.extract };
      }
      if (action === 'scroll') {
        abort();
        await delay(latency.scroll);
        const page = pages.get(id);
        if (page) page.scrolls += 1;
        return { ok: true };
      }
      if (action === 'read') {
        abort();
        await delay(latency.read);
        const page = pages.get(id);
        return {
          title: `Detail ${page?.index ?? 0}`,
          url: `https://fixture.test/detail/${page?.index ?? 0}?xsec_token=detail-token-${page?.index ?? 0}`,
          text: `Body of detail ${page?.index ?? 0}. `.repeat(200),
          readyState: 'complete', truncated: true
        };
      }
      if (action === 'close') {
        await delay(latency.close);
        const page = pages.get(id);
        if (page) page.closed = true;
        return { mode: 'closed' };
      }
      if (action === 'handoff') return { mode: 'human' };
      if (action === 'ungroup') return { mode: 'human', ungrouped: true };
      return { ok: true };
    }
  };
}

function fixture({ cards, stateDir }) {
  const archive = memoryArchive();
  const bridge = fakeBridge({ cards });
  const safety = createSafety({ stateDir });
  const workspace = createWorkspace({
    archive, bridge, safety,
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '10' })
  });
  const workflow = createWorkflow({
    workspace, safety, stateDir, store: createRunStore({ stateDir })
  });
  return { archive, bridge, safety, workspace, workflow };
}

const feedSteps = cards => [
  { type: 'open', url: FEED, as: 'feed', name: 'bench-feed' },
  // extract keeps scrolling on its own until the row limit is reached (or a pass is empty),
  // so one step covers the whole virtual list.
  { type: 'extract', session: '$feed', root: 'section.card', limit: cards, fields, as: 'cards' },
  { type: 'assert', from: '$cards', atLeast: cards }
];

function definitions(cards, { r1Profile = 'safe', gProfile = 'fast' } = {}) {
  const r1 = { name: 'bench-r1', budgetMs: 120_000, safety: { profile: r1Profile }, steps: feedSteps(cards) };
  const g = {
    name: 'bench-g', budgetMs: 120_000, safety: { profile: gProfile, allowFast: true },
    steps: [
      ...feedSteps(cards),
      {
        type: 'open_batch', from: '$cards', field: 'href', batchSize: 9, concurrency: 9,
        ramp: [3, 6], referrer: FEED, read: { maxChars: 1200 }, batchPauseMs: 200, as: 'reads'
      }
    ]
  };
  return { r1, g };
}

const summary = (digest, name) => ({
  name: name ?? digest.name ?? null,
  ok: digest.ok,
  partial: digest.partial,
  reason: digest.reason ?? null,
  elapsedMs: digest.elapsedMs,
  budgetMs: digest.budgetMs,
  counts: digest.counts,
  peakTabs: digest.peakTabs,
  navigations: digest.navigations,
  detailNavigations: digest.detailNavigations,
  navigationsPerMinute: digest.navigationsPerMinute,
  challenge: digest.challenge,
  artifact: digest.artifact,
  phases: digest.phases.map(phase => ({
    name: phase.name, type: phase.type, durationMs: phase.durationMs,
    count: phase.count, concurrency: phase.concurrency, peakTabs: phase.peakTabs,
    navigations: phase.navigations, ok: phase.ok
  }))
});

function checkR1(digest) {
  const problems = [];
  if (!digest.ok || digest.partial) problems.push(`R1 finished ok=${digest.ok} partial=${digest.partial}`);
  if (digest.cards.length !== digest.counts.extracted || digest.cards.length === 0)
    problems.push(`R1 expected cards, got ${digest.cards.length}`);
  if (digest.detailNavigations !== 0) problems.push(`R1 opened ${digest.detailNavigations} detail tabs`);
  if (digest.reads.length !== 0) problems.push(`R1 read ${digest.reads.length} detail tabs`);
  if (digest.peakTabs !== 1) problems.push(`R1 peakTabs=${digest.peakTabs}, expected 1`);
  if (digest.navigations !== 1) problems.push(`R1 navigations=${digest.navigations}, expected 1`);
  if (JSON.stringify(digest).includes('tok-')) problems.push('R1 digest leaked a raw token');
  return problems;
}

function checkG(digest, cards) {
  const problems = [];
  if (!digest.ok || digest.partial) problems.push(`G finished ok=${digest.ok} partial=${digest.partial} (${digest.reason})`);
  if (digest.cards.length !== cards) problems.push(`G extracted ${digest.cards.length}/${cards} cards`);
  if (digest.reads.length !== cards) problems.push(`G read ${digest.reads.length}/${cards} details`);
  if (digest.detailNavigations !== cards) problems.push(`G detailNavigations=${digest.detailNavigations}, expected ${cards}`);
  if (digest.navigations !== cards + 1) problems.push(`G navigations=${digest.navigations}, expected ${cards + 1}`);
  if (digest.peakTabs > 10) problems.push(`G peakTabs=${digest.peakTabs} exceeds 10`);
  if (digest.challenge) problems.push('G fixture reported a challenge');
  if (digest.counts.closed !== cards + 1) problems.push(`G closed=${digest.counts.closed}, expected ${cards + 1}`);
  if (digest.artifact) {
    const artifact = readFileSync(digest.artifact, 'utf8');
    if (artifact.includes('tok-') || artifact.includes('detail-token-'))
      problems.push('G artifact leaked a raw token');
  } else problems.push('G wrote no artifact');
  return problems;
}

function format(digest, label) {
  const lines = [];
  const elapsed = (digest.elapsedMs / 1000).toFixed(1);
  lines.push(`${label}: ok=${digest.ok} partial=${digest.partial} elapsed=${elapsed}s ` +
    `cards=${digest.cards.length} reads=${digest.reads.length} ` +
    `opened=${digest.counts.opened} closed=${digest.counts.closed} ` +
    `peakTabs=${digest.peakTabs} navigations=${digest.navigations} ` +
    `detailNavigations=${digest.detailNavigations} nav/min=${digest.navigationsPerMinute}`);
  for (const phase of digest.phases)
    lines.push(`  ${phase.name.padEnd(10)} ${phase.type.padEnd(12)} ` +
      `${String(phase.durationMs).padStart(6)}ms count=${phase.count} ` +
      `concurrency=${phase.concurrency} peakTabs=${phase.peakTabs} navigations=${phase.navigations} ok=${phase.ok}`);
  return lines.join('\n');
}

// Exported for tests and for reuse by other local harnesses.
export async function runBenchmark({ cards = 50, r1Profile = 'safe', gProfile = 'fast', stateDir = null } = {}) {
  const owned = !stateDir;
  const directory = stateDir || mkdtempSync(join(tmpdir(), 'tab-ferre-bench-'));
  const f = fixture({ cards, stateDir: directory });
  const defs = definitions(cards, { r1Profile, gProfile });
  const results = {};
  try {
    results.r1 = await f.workflow.run(defs.r1);
    results.g = await f.workflow.run(defs.g);
  } finally {
    // Let any abandoned close finish before the temp directory disappears.
    await delay(50);
    if (owned) rmSync(directory, { recursive: true, force: true });
  }
  return results;
}

async function main() {
  const argv = process.argv.slice(2), options = {}, positional = [];
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (!item.startsWith('--')) { positional.push(item); continue; }
    const split = item.indexOf('=');
    if (split > 0) options[item.slice(2, split)] = item.slice(split + 1);
    else if (['json', 'keep-state'].includes(item.slice(2))) options[item.slice(2)] = true;
    else options[item.slice(2)] = argv[++index];
  }
  const mode = positional[0] || 'all';
  if (!['r1', 'g', 'all'].includes(mode)) {
    console.error('Usage: node scripts/bench.js [r1|g|all] [--cards N] [--json] [--keep-state] [--profile safe|balanced|fast]');
    process.exitCode = 2;
    return;
  }
  const cards = options.cards === undefined ? 50 : Number(options.cards);
  if (!Number.isInteger(cards) || cards < 2 || cards > 50) {
    console.error('--cards must be an integer between 2 and 50');
    process.exitCode = 2;
    return;
  }
  const profile = options.profile;
  if (profile !== undefined && !['safe', 'balanced', 'fast'].includes(profile)) {
    console.error('--profile must be safe, balanced or fast');
    process.exitCode = 2;
    return;
  }
  const r1Profile = profile || 'safe';
  const gProfile = profile || 'fast';
  if (mode === 'g' && gProfile === 'safe' && cards > 3) {
    console.error('G needs many detail tabs; the safe profile allows only four active tabs. Use --profile balanced or fast.');
    process.exitCode = 2;
    return;
  }
  const keepState = options['keep-state'] === true;
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-bench-'));
  const f = fixture({ cards, stateDir });
  const defs = definitions(cards, { r1Profile, gProfile });
  const results = {}, problems = [];
  try {
    if (mode !== 'g') {
      results.r1 = await f.workflow.run(defs.r1);
      problems.push(...checkR1(results.r1));
    }
    if (mode !== 'r1') {
      results.g = await f.workflow.run(defs.g);
      problems.push(...checkG(results.g, cards));
    }
  } finally {
    await delay(50);
    if (keepState) console.error(`benchmark state kept at ${stateDir}`);
    else rmSync(stateDir, { recursive: true, force: true });
  }
  if (options.json === true) {
    console.log(JSON.stringify(Object.fromEntries(Object.entries(results).map(([key, digest]) =>
      [key, summary(digest, key.toUpperCase())])), null, 2));
  } else {
    if (results.r1) console.log(format(results.r1, 'R1'));
    if (results.g) console.log(format(results.g, 'G'));
  }
  if (problems.length) {
    console.error('benchmark invariants failed:');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
