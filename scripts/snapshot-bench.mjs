#!/usr/bin/env node
// Snapshot payload benchmark for the 50-card feed shape: compares the full tree returned
// after an action with the default delta against the previous snapshot. Measures the JSON
// bytes an agent receives and the in-process time to produce the result.
//
// Usage: node scripts/snapshot-bench.mjs [--cards N] [--rounds N]

import { performance } from 'node:perf_hooks';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const cards = option('--cards', 50);
const rounds = option('--rounds', 20);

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

// A feed snapshot: each card is a link title plus author/likes/comments text nodes, matching
// the fields the小红书 card shape exposes. Refs are stable for cards already on screen.
function feedNodes(count) {
  const nodes = [];
  for (let index = 0; index < count; index++) {
    const ref = `card-${index}`;
    nodes.push(
      { ref, role: 'link', name: `笔记标题 ${index + 1}`, depth: 2, href: `https://fixture.test/note/${index + 1}` },
      { ref: `${ref}-author`, role: 'text', name: `作者 ${index + 1}`, depth: 3 },
      { ref: `${ref}-likes`, role: 'text', name: `${100 + index} 赞`, depth: 3 },
      { ref: `${ref}-comments`, role: 'text', name: `${10 + (index % 20)} 评论`, depth: 3 },
      { ref: `${ref}-image`, role: 'image', name: `封面 ${index + 1}`, depth: 3 }
    );
  }
  return nodes;
}

let currentNodes = feedNodes(30);
const bridge = {
  ws: {},
  async call(session, action) {
    if (action === 'open') return { mode: 'agent', windowId: 1 };
    if (action === 'close') return { mode: 'closed' };
    if (action === 'scroll') return { ok: true };
    if (action === 'snapshot') return { nodes: structuredClone(currentNodes), document: 'doc-1', title: '探索', url: 'https://fixture.test/explore' };
    return { ok: true };
  }
};
const workspace = createWorkspace({
  archive: memoryArchive(), bridge,
  policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '2' })
});
const owner = 'a'.repeat(32);

const bytesOf = value => Buffer.byteLength(JSON.stringify(value));
const opened = await workspace.open(owner, { url: 'https://fixture.test/explore', name: 'bench', new_round: true }, Date.now());
const measure = async argsForSnapshot => {
  const samples = [];
  for (let round = 0; round < rounds; round++) {
    currentNodes = feedNodes(30);
    await workspace.perform({ owner }, opened.id, 'snapshot', { full: true });
    currentNodes = feedNodes(cards);
    await workspace.perform({ owner }, opened.id, 'scroll', { dy: 800 });
    const started = performance.now();
    const result = await workspace.perform({ owner }, opened.id, 'snapshot', argsForSnapshot);
    const elapsed = performance.now() - started;
    // Include the round trip the agent pays: serialize the reply and parse it back.
    const payload = JSON.stringify(result);
    JSON.parse(payload);
    samples.push({ bytes: Buffer.byteLength(payload), elapsed });
  }
  const totalBytes = samples.reduce((sum, sample) => sum + sample.bytes, 0);
  const totalElapsed = samples.reduce((sum, sample) => sum + sample.elapsed, 0);
  return {
    bytes: Math.round(totalBytes / samples.length),
    ms: Number((totalElapsed / samples.length).toFixed(2))
  };
};

const full = await measure({ full: true });
const delta = await measure({});
await workspace.perform({ owner }, opened.id, 'close', {});
const reduction = (before, after) => `${((1 - after / before) * 100).toFixed(1)}%`;
console.log(`cards=${cards} rounds=${rounds}`);
console.log(`full  : ${full.bytes} bytes, ${full.ms} ms`);
console.log(`delta : ${delta.bytes} bytes, ${delta.ms} ms`);
console.log(`saved : ${reduction(full.bytes, delta.bytes)} bytes, ${reduction(full.ms, delta.ms)} time`);
