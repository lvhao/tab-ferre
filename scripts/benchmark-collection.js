#!/usr/bin/env node
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startCollectionFixture } from '../test/fixture-server.js';
import { collectionTemplate } from './collection-template.js';

const values = new Map();
for (let index = 2; index < process.argv.length; index++) {
  const key = process.argv[index];
  if (key === '--fallback') values.set('fallback', true);
  else if (key.startsWith('--')) values.set(key.slice(2), process.argv[++index]);
  else throw new Error(`Unexpected argument: ${key}`);
}
const count = Number(values.get('count') || 50);
assert.ok(Number.isInteger(count) && count >= 1 && count <= 50);
const fixture = await startCollectionFixture();
const url = new URL(fixture.url);
url.searchParams.set('count', count);
url.searchParams.set('delayMin', values.get('delay-min') || '300');
url.searchParams.set('delayMax', values.get('delay-max') || '500');
if (values.has('fail-at')) {
  url.searchParams.set('failAt', values.get('fail-at'));
  url.searchParams.set('failure', values.get('failure') || '461');
}
// This runner only opens its own loopback fixture through TabFerre. It does not create a
// browser, connect another driver to Chrome, visit a real site, or execute page JavaScript.
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../bin/tab-ferre.js', import.meta.url)), 'mcp'],
  env: { ...process.env, TAB_FERRE_NO_LAUNCH: '1' }, stderr: 'inherit'
});
const client = new Client({ name: 'collection-fixture-benchmark', version: '1.0.0' });
let session, batchCalls = 0;
async function call(name, args = {}) {
  if (name === 'batch') batchCalls++;
  const response = await client.callTool({ name: `tab_ferre_${name}`, arguments: args }, undefined, { timeout: 120000 });
  const result = JSON.parse(response.content.find(block => block.type === 'text')?.text || '{}');
  if (response.isError) throw Object.assign(new Error(result.error), { code: result.code });
  return result;
}
try {
  await client.connect(transport);
  const preparationStarted = performance.now();
  session = (await call('open', { url: url.href, name: 'Batch collection QA', new_round: true })).id;
  await call('snapshot', { session, frames: 'top', compact: true });
  await call('keep_live', { session, enabled: true });
  await call('wait', { session, condition: 'selector', value: '#notes .note', minChars: 8, timeout: 5000 });
  const snapshot = await call('snapshot', { session, selector: '#notes', frames: 'top', interactive: true });
  const items = snapshot.nodes.filter(node => node.role === 'button' && /^Open note /.test(node.name)).map(node => node.ref);
  assert.equal(items.length, count);
  const fallback = values.has('fallback');
  const preparationMs = Math.round((performance.now() - preparationStarted) * 100) / 100;
  const started = performance.now();
  const batch = await call('batch', {
    session, items,
    steps: collectionTemplate({ fallback }),
    options: { jitterMs: [100, 300], pauseEvery: 10, pauseMs: [1500, 2500], timeoutMs: fallback ? 75000 : 60000 }
  });
  const mcpWallMs = Math.round((performance.now() - started) * 100) / 100;
  const returnedAt = Date.now();
  const riskResponses = fixture.requests.filter(request => request.id === Number(values.get('fail-at')) && request.finishedAt).map(request => request.finishedAt);
  const riskAt = Math.min(...riskResponses);
  const circuitBreakerMs = Number.isFinite(riskAt) ? returnedAt - riskAt : undefined;
  let metrics;
  if (batch.mode !== 'human') metrics = JSON.parse((await call('get', { session, kind: 'text', selector: '#metrics', maxChars: 20000 })).value);
  const report = {
    driver: 'real Chrome via TabFerre MCP', mode: fallback ? 'selector fallback' : 'CDP Network',
    count, batchCalls, preparationMs, mcpWallMs, totalWallMs: Math.round((preparationMs + mcpWallMs) * 100) / 100,
    timing: batch.timing, completed: batch.completed,
    ok: batch.ok, error: batch.error || null, circuitBreakerMs, metrics,
    requests: fixture.requests, batch
  };
  if (values.has('output')) writeFileSync(values.get('output'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ ...report, batch: undefined, requests: fixture.requests.map(({ id, kind, url, status, delayMs }) => ({ id, kind, url, status, delayMs })) }, null, 2));
  assert.equal(batchCalls, 1);
  if (!values.has('fail-at')) {
    assert.equal(batch.ok, true, JSON.stringify(batch.error));
    assert.equal(batch.completed, count);
    assert.ok(mcpWallMs <= (fallback ? 75000 : 60000));
    assert.equal(metrics.trustedClicks, count);
    assert.equal(metrics.untrustedClicks, 0);
    assert.equal(metrics.maxOpenDetails, 1);
    assert.equal(fixture.requests.length, count * 2);
    assert.equal(metrics.requests, count * 2);
    for (let id = 1; id <= count; id++) {
      assert.equal(fixture.requests.filter(request => request.id === id).length, 2);
      assert.ok(metrics.notes.find(note => note.id === id)?.isTrusted);
      const item = batch.successes[id - 1];
      assert.match(item.results.find(step => step.action === 'get').result.value, new RegExp(`Fixture note ${id}\\b`));
    }
  } else {
    assert.equal(batch.ok, false);
    assert.equal(batch.error.code, 'CHALLENGE');
    assert.equal(batch.mode, 'human');
    assert.ok(circuitBreakerMs >= 0 && circuitBreakerMs < 1000, 'response-to-return circuit breaker <= 1s');
  }
} finally {
  if (session) await call('round_end').catch(() => {});
  await client.close();
  await fixture.close();
}
