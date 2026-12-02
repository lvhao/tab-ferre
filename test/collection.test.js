import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionFixture, collectionSteps } from './collection-fixture.js';
import { collectBatch } from '../extension/batch.js';
import { bridgeTimeout } from '../src/native-bridge.js';
import { toolList } from '../src/mcp.js';
import { runSteps } from '../src/batch.js';
import { collectionTemplate } from '../scripts/collection-template.js';

const options = { jitterMs: [0, 0], pauseEvery: 0 };

test('extension-side batch processes one tab strictly in order with per-item network cursors and compact results', async context => {
  const { tabs, host, refs, state } = await collectionFixture(context);
  const result = await tabs.execute('collection', 'batch', { items: refs, steps: collectionSteps, options });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.completed, 5);
  assert.equal(result.failures.length, 0);
  assert.deepEqual(state.clicks, [1, 2, 3, 4, 5]);
  assert.equal(state.maxActive, 1);
  assert.equal(host.tabs.size, 1);
  assert.equal(state.requests.length, 10);
  for (const [index, item] of result.successes.entries()) {
    const captured = item.results.find(step => step.action === 'capture').result.records;
    assert.equal(captured.length, 2);
    assert.ok(captured.every(record => record.body.id === index + 1));
    assert.match(item.results.find(step => step.action === 'get').result.value, new RegExp(`Title ${index + 1}`));
    assert.equal(item.results[0].result.native, true);
    assert.ok(item.timings.click > 0);
    assert.ok(item.timings.wait > 0);
  }
  assert.equal(result.timing.phases.click.count, 5);
  assert.ok(result.timing.phases.wait.p90Ms >= result.timing.phases.wait.p50Ms);
  assert.equal(result.network.records.length, 10);
  assert.equal(result.network.active, false, 'temporary batch observation is stopped');
  assert.deepEqual(host.focus, []);
  assert.equal(host.inputs.filter(event => event.args?.type === 'mousePressed').length, 5);
});

test('batch waits for the comment data response instead of its CORS preflight', async context => {
  const { tabs, refs, host, tab, win } = await collectionFixture(context, {
    count: 1, delay: (id, kind) => kind === 'comments' ? 180 : 10
  });
  await tabs.execute('collection', 'network', { op: 'start', match: ['/api/'], body: false });
  win.document.querySelector('.note').addEventListener('click', () => {
    win.document.querySelector('#comments').textContent = '加载中';
    const requestId = 'comments-preflight', url = 'https://fixture.test/api/comments?id=1';
    const emit = (method, params) => host.chrome.debugger.onEvent.fire({ tabId: tab.id }, method, params);
    emit('Network.requestWillBeSent', { requestId, type: 'Other', request: { url, method: 'OPTIONS' } });
    emit('Network.responseReceived', { requestId, response: { url, status: 200, mimeType: '' } });
    emit('Network.loadingFinished', { requestId });
  }, { capture: true });
  const result = await tabs.execute('collection', 'batch', { items: refs, steps: collectionSteps, options });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.completed, 1);
  const steps = result.successes[0].results;
  assert.match(steps.find(step => step.action === 'get').result.value, /Title 1.*Comment 1/);
  assert.doesNotMatch(steps.find(step => step.action === 'get').result.value, /加载中/);
  const captured = steps.find(step => step.action === 'capture').result.records;
  assert.equal(captured.length, 2);
  assert.ok(captured.every(record => record.method === 'GET'));
});

test('selector fallback waits for minimum text and only reads the scoped detail container', async context => {
  const { tabs, refs } = await collectionFixture(context, { count: 3, delay: 50 });
  const result = await tabs.execute('collection', 'batch', { items: refs, options, steps: [
    { action: 'click' },
    { action: 'wait', args: { condition: 'selector', value: '#comments', minChars: 8, timeout: 1000 } },
    { action: 'read', args: { selector: '#detail', maxChars: 80 } },
    { action: 'back' }
  ] });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.completed, 3);
  assert.match(result.successes[2].results[2].result.text, /Title 3/);
  assert.doesNotMatch(result.successes[2].results[2].result.text, /Note 1|Note 2/);
});

test('fallback template waits for independently arriving detail and comment content', async context => {
  const { tabs, refs } = await collectionFixture(context, { count: 1, delay: (id, kind) => kind === 'comments' ? 10 : 180 });
  const result = await tabs.execute('collection', 'batch', { items: refs, steps: collectionTemplate({ fallback: true }), options });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.match(result.successes[0].results.find(step => step.action === 'get').result.value, /Title 1.*First paragraph 1.*Comment 1/);
});

test('unavailable CDP Network is reported explicitly and selector fallback remains usable', async context => {
  const { tabs, refs } = await collectionFixture(context, { count: 1, networkAvailable: false });
  await assert.rejects(tabs.execute('collection', 'network', { op: 'start', match: ['/api/'] }), error => error.code === 'UNAVAILABLE');
  const unavailable = await tabs.execute('collection', 'batch', { items: refs, steps: collectionSteps, options });
  assert.equal(unavailable.completed, 0);
  assert.equal(unavailable.error.code, 'UNAVAILABLE');
  const fallback = await tabs.execute('collection', 'batch', { items: refs, steps: collectionTemplate({ fallback: true }), options });
  assert.equal(fallback.ok, true, JSON.stringify(fallback.error));
  assert.equal(fallback.network.available, false);
});

for (const failure of ['HTTP_461', 'CAPTCHA', 'SLIDER', 'RATE_LIMIT']) {
  test(`batch circuit breaker stops within 1s on ${failure}, preserves completed items and hands off`, async context => {
    const { tabs, refs, state, events, host } = await collectionFixture(context, { count: 5, delay: 20, failAt: 2, failure });
    const started = performance.now();
    const result = await tabs.execute('collection', 'batch', { items: refs, steps: collectionSteps, options });
    assert.equal(result.ok, false);
    assert.equal(result.completed, 1);
    assert.equal(result.error.code, 'CHALLENGE');
    assert.equal(result.error.type, failure);
    assert.equal(result.mode, 'human');
    assert.deepEqual(state.clicks, [1, 2]);
    assert.ok(performance.now() - started < 1000, 'includes first successful item, detection and handoff');
    assert.ok(events.some(event => event.mode === 'human'));
    assert.equal(host.attached.size, 0);
    await assert.rejects(tabs.execute('collection', 'read'), error => error.code === 'HUMAN_CONTROL');
  });
}

test('batch challenge uses the verified handoff path and reports a failed detach without losing partial results', async context => {
  const { tabs, refs, host } = await collectionFixture(context, { count: 3, failAt: 2 });
  const detach = host.chrome.debugger.detach;
  host.chrome.debugger.detach = async () => { throw new Error('Detach failed'); };
  try {
    const result = await tabs.execute('collection', 'batch', { items: refs, steps: collectionSteps, options });
    assert.equal(result.completed, 1);
    assert.equal(result.error.code, 'CHALLENGE');
    assert.match(result.error.error, /automatic handoff could not be confirmed/);
    assert.doesNotMatch(result.error.error, /has been handed off/);
    assert.equal(result.mode, 'human');
    assert.equal(host.attached.size, 1, 'failed detach must not be claimed as confirmed');
    await assert.rejects(tabs.execute('collection', 'press', { key: 'Escape' }), error => error.code === 'HUMAN_CONTROL');
  } finally { host.chrome.debugger.detach = detach; }
});

test('batch cancellation fences a held input so no late event or fallback reaches the page', async context => {
  const { tabs, refs, host, tab, state } = await collectionFixture(context, { count: 3 });
  const send = host.chrome.debugger.sendCommand;
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let block = true;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    if (block && method === 'Input.dispatchMouseEvent' && args.type === 'mouseMoved') {
      entered.resolve();
      await held.promise;
    }
    return send(target, method, args);
  };
  const batching = tabs.execute('collection', 'batch', { items: refs, steps: collectionSteps, options });
  await entered.promise;
  host.chrome.debugger.onEvent.fire({ tabId: tab.id }, 'Network.responseReceived', { response: { status: 461, url: 'https://fixture.test/blocked' } });
  const result = await batching;
  assert.equal(result.error.type, 'HTTP_461');
  assert.equal(result.completed, 0);
  assert.equal(state.clicks.length, 0);
  block = false;
  held.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(state.clicks.length, 0);
  assert.equal(host.inputs.filter(event => event.args?.type === 'mousePressed').length, 0);
});

test('batch deadline returns partial results rather than letting the 20s bridge limit truncate a 50-item job', async context => {
  const { tabs, refs } = await collectionFixture(context, { count: 2 });
  const result = await tabs.execute('collection', 'batch', { items: refs, steps: [{ action: 'wait', args: { condition: 'time', value: '5000' } }], options: { ...options, timeoutMs: 1000 } });
  assert.equal(result.error.code, 'COMMAND_TIMEOUT');
  assert.equal(result.error.type, 'BATCH_TIMEOUT');
  assert.equal(result.completed, 0);
  assert.ok(result.timing.wallMs < 1800);
  assert.equal(bridgeTimeout('batch', {}, 20000), 70000);
  assert.equal(bridgeTimeout('read', {}, 20000), 20000);
  assert.ok(toolList('core').some(tool => tool.name === 'tab_ferre_batch'));
  assert.ok(toolList('core').some(tool => tool.name === 'tab_ferre_network'));
  assert.equal((await tabs.execute('collection', 'read')).title, '');
});

test('default batch pacing is bounded, sequential and skipped after the last item', async () => {
  const delays = [], calls = [];
  const result = await collectBatch({ items: Array.from({ length: 12 }, (_, index) => `r${index}`), steps: [{ action: 'click' }] }, {
    perform: async (action, args) => { calls.push({ action, args }); return { native: true }; },
    pause: async delay => delays.push(delay), random: () => .5
  });
  assert.equal(result.completed, 12);
  assert.equal(delays.filter(delay => delay === 200).length, 11);
  assert.equal(delays.filter(delay => delay === 2000).length, 1);
  assert.ok(calls.every(call => call.args.humanize === false));
});

test('a collected item stays completed if the circuit breaker interrupts the following pacing pause', async () => {
  const controller = new AbortController();
  const result = await collectBatch({ items: ['r1', 'r2'], steps: [{ action: 'read' }] }, {
    signal: controller.signal, perform: async () => ({ text: 'collected' }),
    pause: async () => {
      controller.abort(Object.assign(new Error('Challenge during jitter'), { code: 'CHALLENGE', type: 'CAPTCHA' }));
      controller.signal.throwIfAborted();
    }
  });
  assert.equal(result.completed, 1);
  assert.equal(result.successes[0].results[0].result.text, 'collected');
  assert.equal(result.failures.length, 0);
  assert.equal(result.error.afterItemIndex, 0);
});

test('batch preserves an existing passive capture and the person can interrupt a long wait', async context => {
  const { tabs, refs, host, tab } = await collectionFixture(context, { count: 2 });
  await tabs.execute('collection', 'network', { op: 'start', match: ['/api/'] });
  const first = await tabs.execute('collection', 'batch', { items: [refs[0]], steps: collectionSteps, options });
  assert.equal(first.ok, true);
  assert.equal((await tabs.execute('collection', 'network', { op: 'list' })).active, true);
  const pending = tabs.execute('collection', 'batch', { items: [refs[1]], steps: [{ action: 'wait', args: { condition: 'time', value: '5000' } }], options });
  await new Promise(resolve => setTimeout(resolve, 30));
  const taking = tabs.switchControl({ type: 'switch', session: 'collection', expected: 'agent' }, {
    id: host.chrome.runtime.id, tab, url: tab.url, frameId: 0
  });
  assert.equal((await pending).error.code, 'HUMAN_CONTROL');
  assert.deepEqual(await taking, { mode: 'human' });
});

test('existing open/snapshot/click/read/run/close sequence still routes through the managed tab surface', async context => {
  const { tabs, refs } = await collectionFixture(context, { count: 1 });
  const result = await runSteps((action, session, args) => tabs.execute(session, action, args), 'collection', [
    { action: 'click', args: { ref: refs[0] } },
    { action: 'wait', args: { condition: 'selector', value: '#comments', minChars: 8 } },
    { action: 'read', args: { selector: '#detail', maxChars: 100 } }
  ]);
  assert.equal(result.ok, true);
  assert.match(result.results[2].result.text, /Title 1/);
  assert.deepEqual(await tabs.execute('collection', 'close'), { mode: 'closed' });
});
