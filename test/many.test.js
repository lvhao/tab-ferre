import assert from 'node:assert/strict';
import test from 'node:test';
import { validate } from '../src/actions.js';
import { allTools, toolList } from '../src/mcp.js';
import {
  closeManyProperties, mapLimit, openManyProperties, rampWaves, readManyProperties,
  redactUrl, sameOriginReferrer
} from '../src/many.js';

const id = 'a'.repeat(36);

test('redactUrl hides credential query values and URL userinfo', () => {
  const query = ['xsec_token=' + 'abc123', 'access_token=' + 'def456', 'note=42'].join('&');
  const redacted = redactUrl(`https://www.xiaohongshu.com/explore/1?${query}`);
  assert.match(redacted, /xsec_token=redacted/);
  assert.match(redacted, /access_token=redacted/);
  assert.match(redacted, /note=42/);
  assert.equal(redactUrl('https://fixture.test/page?q=1&sessionid=abc'),
    'https://fixture.test/page?q=1&sessionid=redacted');
  assert.equal(redactUrl('https://fixture.test/page?accessToken=' + 'abc123'),
    'https://fixture.test/page?accessToken=redacted');
  assert.equal(redactUrl('https://fixture.test/page?q=1'), 'https://fixture.test/page?q=1');
  assert.equal(redactUrl('javascript:alert(1)'), 'javascript:alert(1)');
  assert.equal(redactUrl('https://user:' + 'pw' + '@fixture.test/'), 'https://fixture.test/');
  assert.equal(redactUrl(undefined), undefined);
});

test('many re-exports the shared redactor so there is only one key list', async () => {
  const shared = await import('../src/redact.js');
  assert.equal(redactUrl, shared.redactUrl);
  // The regression that started this work: accesskey used to survive a re-export drift.
  assert.equal(redactUrl('https://fixture.test/x?accesskey=' + 'tok'),
    'https://fixture.test/x?accesskey=redacted');
  assert.equal(redactUrl('https://fixture.test/x?access_key=' + 'tok'),
    'https://fixture.test/x?access_key=redacted');
  assert.equal(redactUrl('https://fixture.test/x?code=' + 'tok' + '&state=' + 'tok2' +
    '&statusCode=200&coupon_code=SAVE10'),
  'https://fixture.test/x?code=redacted&state=redacted&statusCode=200&coupon_code=SAVE10');
  assert.equal(redactUrl('https://fixture.test/x#access_token=' + 'tok' + '&next=keep'),
    'https://fixture.test/x#access_token=redacted&next=keep');
});

test('sameOriginReferrer keeps only a plain same-origin http(s) URL', () => {
  assert.equal(sameOriginReferrer('https://fixture.test/explore', 'https://fixture.test'),
    'https://fixture.test/explore');
  assert.equal(sameOriginReferrer('https://other.test/explore', 'https://fixture.test'), undefined);
  assert.equal(sameOriginReferrer('javascript:alert(1)', 'https://fixture.test'), undefined);
  assert.equal(sameOriginReferrer('https://user:' + 'pw' + '@fixture.test/', 'https://fixture.test'), undefined);
  assert.equal(sameOriginReferrer(undefined, 'https://fixture.test'), undefined);
});

test('rampWaves takes the ramp sizes then falls back to concurrency', () => {
  assert.deepEqual(rampWaves([3, 6, 9], 9, 10), [3, 6, 1]);
  assert.deepEqual(rampWaves(undefined, 9, 10), [9, 1]);
  assert.deepEqual(rampWaves([9], 3, 10), [3, 3, 3, 1]);
  assert.deepEqual(rampWaves([1, 1], 2, 3), [1, 1, 1]);
  assert.deepEqual(rampWaves([3], 9, 0), []);
});

test('mapLimit keeps input order and never exceeds its concurrency', async () => {
  let inflight = 0, peak = 0;
  const result = await mapLimit([1, 2, 3, 4, 5], 2, async (item, index) => {
    inflight += 1;
    peak = Math.max(peak, inflight);
    await new Promise(resolve => setImmediate(resolve));
    inflight -= 1;
    return `${index}:${item}`;
  });
  assert.deepEqual(result, ['0:1', '1:2', '2:3', '3:4', '4:5']);
  assert.equal(peak, 2);
});

test('batch schemas bound sessions, tabs, concurrency and text size', () => {
  assert.deepEqual(validate(readManyProperties, { sessions: [id] }), { sessions: [id] });
  assert.throws(() => validate(readManyProperties, {
    sessions: Array.from({ length: 11 }, () => id)
  }), /Invalid sessions/);
  assert.throws(() => validate(readManyProperties, { sessions: [id], concurrency: 11 }), /Invalid concurrency/);
  assert.throws(() => validate(readManyProperties, { sessions: [id], concurrency: 0 }), /Invalid concurrency/);
  assert.throws(() => validate(readManyProperties, { sessions: [id], maxChars: 0 }), /Invalid maxChars/);
  assert.throws(() => validate(readManyProperties, { sessions: [id], extra: true }), /Unexpected arguments/);
  assert.throws(() => validate(closeManyProperties, { sessions: [id, id], concurrency: 0 }), /Invalid concurrency/);
  assert.throws(() => validate(openManyProperties, { urls: [] }), /Invalid urls/);
  assert.throws(() => validate(openManyProperties, {
    urls: Array.from({ length: 11 }, (_, index) => `https://fixture.test/${index}`)
  }), /Invalid urls/);
  assert.throws(() => validate(openManyProperties, { urls: ['https://fixture.test'], ramp: [11] }), /Invalid ramp/);
  assert.throws(() => validate(openManyProperties, { urls: ['https://fixture.test'], batchPauseMs: 10001 }),
    /Invalid batchPauseMs/);
  assert.throws(() => validate(openManyProperties, { urls: ['https://fixture.test'], cleanup: 'other' }),
    /Invalid cleanup/);
});

test('batch tools are part of the core MCP surface', () => {
  const core = new Set(toolList('core').map(tool => tool.name));
  const full = new Map(toolList('full').map(tool => [tool.name, tool]));
  for (const name of ['tab_ferre_read_many', 'tab_ferre_close_many', 'tab_ferre_open_many']) {
    assert.ok(core.has(name), `missing core tool ${name}`);
    assert.ok(full.has(name), `missing full tool ${name}`);
  }
  const openMany = allTools.find(tool => tool.name === 'tab_ferre_open_many');
  assert.deepEqual(openMany.inputSchema.required, ['urls']);
  assert.equal(openMany.inputSchema.additionalProperties, false);
  assert.equal(openMany.inputSchema.properties.urls.maxItems, 10);
  assert.equal(allTools.find(tool => tool.name === 'tab_ferre_read_many').inputSchema.properties.sessions.maxItems, 10);
  assert.equal(allTools.find(tool => tool.name === 'tab_ferre_close_many').inputSchema.properties.sessions.maxItems, 10);
});
