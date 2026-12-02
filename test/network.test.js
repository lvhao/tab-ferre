import assert from 'node:assert/strict';
import test from 'node:test';
import { PassiveNetwork, urlPatterns } from '../extension/network.js';

async function response(network, id, { url = `https://fixture.test/api/detail/${id}`, body = { id }, status = 200, base64 = false, method = 'GET', resourceType = 'XHR' } = {}) {
  await network.event('Network.requestWillBeSent', { requestId: id, type: resourceType, request: { url, method, headers: { Cookie: 'not-exported' }, postData: 'not-exported' } });
  await network.event('Network.responseReceived', { requestId: id, response: { url, status, mimeType: 'application/json', headers: { 'Set-Cookie': 'not-exported' } } });
  await network.event('Network.loadingFinished', { requestId: id });
}

function fixture() {
  const calls = [], risks = [], bodies = new Map();
  const network = new PassiveNetwork(async (method, args) => {
    calls.push({ method, args });
    return bodies.get(args.requestId) || { body: JSON.stringify({ id: args.requestId }) };
  }, detail => risks.push(detail));
  return { calls, risks, bodies, network };
}

test('passive network only reads matched finished responses and never exports headers or request payloads', async () => {
  const { network, calls } = fixture();
  network.start({ match: ['/api/detail/'], max: 3 });
  await response(network, 'ignored', { url: 'https://fixture.test/image.png' });
  assert.equal(calls.length, 0);
  await response(network, 'a');
  const result = network.list();
  assert.equal(result.records.length, 1);
  assert.deepEqual(result.records[0].body, { id: 'a' });
  assert.equal(result.records[0].ready, true);
  assert.deepEqual(calls, [{ method: 'Network.getResponseBody', args: { requestId: 'a' } }]);
  assert.doesNotMatch(JSON.stringify(result), /Cookie|headers|postData|not-exported/);
  result.records[0].body.id = 'mutated';
  assert.equal(network.list().records[0].body.id, 'a', 'callers cannot mutate the ring');
});

test('network ring caps records and counts responses from each item request cursor, not old completions', async () => {
  const { network } = fixture();
  network.start({ match: ['/api/'], max: 2 });
  await response(network, 'old');
  const cursor = network.mark();
  await response(network, 'new');
  assert.equal(network.ready([{ match: '/detail/', count: 2 }], cursor).ok, false);
  assert.equal(network.ready([{ match: '/detail/', count: 1 }], cursor).ok, true);
  await response(network, 'newest');
  assert.equal(network.list().dropped, 1);
  assert.deepEqual(network.list().records.map(record => record.requestId), ['new', 'newest']);
  assert.equal(network.list({ since: cursor, includeBody: false }).records.length, 2);
  assert.ok(!Object.hasOwn(network.list({ includeBody: false }).records[0], 'body'));
});

test('an old request finishing after a checkpoint cannot satisfy a new item wait', async () => {
  const { network } = fixture();
  network.start({ match: ['/api/'] });
  await network.event('Network.requestWillBeSent', { requestId: 'old', request: { url: 'https://fixture.test/api/detail/1' } });
  const cursor = network.mark();
  await network.event('Network.responseReceived', { requestId: 'old', response: { status: 200 } });
  await network.event('Network.loadingFinished', { requestId: 'old' });
  assert.equal(network.ready([{ match: '/api/detail/' }], cursor).ok, false);
});

test('CORS preflights neither satisfy waits nor displace captured data responses', async () => {
  const { network, calls } = fixture();
  const url = 'https://fixture.test/api/comments?id=1';
  network.start({ match: ['/api/'], max: 1 });
  const cursor = network.mark();
  for (const resourceType of ['Other', 'Preflight']) {
    await response(network, `preflight-${resourceType}`, { url, method: 'OPTIONS', resourceType });
    assert.equal(network.ready([{ match: '/api/comments' }], cursor).ok, false);
  }
  assert.equal(network.list().records.length, 0);
  assert.equal(calls.length, 0, 'preflights have no data body to fetch');
  await response(network, 'comments', { url });
  assert.equal(network.ready([{ match: '/api/comments' }], cursor).ok, true);
  assert.deepEqual(network.list().records.map(record => record.requestId), ['comments']);
  assert.equal(network.list().dropped, 0);
});

test('an HTTP 461 preflight still trips the challenge circuit breaker without fetching a body', async () => {
  const { network, calls, risks } = fixture();
  network.start({ match: ['/api/'] });
  await response(network, 'preflight', { method: 'OPTIONS', status: 461, resourceType: 'Other' });
  assert.equal(risks[0].type, 'HTTP_461');
  assert.equal(calls.length, 0);
  assert.equal(network.list().records.length, 0);
});

test('network JSON decoding handles base64 UTF-8 and refuses oversized or non-JSON bodies', async () => {
  const { network, bodies } = fixture();
  network.start({ match: ['/api/'], maxBodyChars: 1024 });
  bodies.set('chinese', { base64Encoded: true, body: Buffer.from(JSON.stringify({ text: '第一段 😀' })).toString('base64') });
  bodies.set('large', { body: JSON.stringify({ text: 'x'.repeat(2048) }) });
  bodies.set('html', { body: '<html>not JSON</html>' });
  await response(network, 'chinese');
  await response(network, 'large');
  await response(network, 'html');
  const records = network.list().records;
  assert.equal(records[0].body.text, '第一段 😀');
  assert.equal(records[1].bodyTruncated, true);
  assert.equal(records[1].body, undefined);
  assert.equal(records[2].bodyError, 'Response is not JSON');
});

test('network stop fences a late body and preserves only the bounded ring', async () => {
  const pending = Promise.withResolvers();
  const network = new PassiveNetwork(() => pending.promise);
  network.start({ match: ['/api/'] });
  await network.event('Network.requestWillBeSent', { requestId: 'a', request: { url: 'https://fixture.test/api/detail/a' } });
  await network.event('Network.responseReceived', { requestId: 'a', response: { status: 200 } });
  const finishing = network.event('Network.loadingFinished', { requestId: 'a' });
  network.stop();
  pending.resolve({ body: '{"private":"late"}' });
  await finishing;
  assert.equal(network.list().active, false);
  assert.equal(network.list().records[0].body, undefined);
});

test('HTTP 461 trips the circuit breaker before any body is fetched, even outside match patterns', async () => {
  const { network, risks, calls, bodies } = fixture();
  network.start({ match: ['/api/detail/'] });
  await network.event('Network.responseReceived', { requestId: 'unmatched', response: { status: 461, url: 'https://fixture.test/blocked' } });
  assert.equal(risks[0].type, 'HTTP_461');
  assert.equal(calls.length, 0);
  bodies.set('rate', { body: '{"code":0,"msg":"访问频繁"}' });
  await response(network, 'rate');
  assert.equal(risks[1].type, 'RATE_LIMIT');
  bodies.set('article', { body: '{"data":{"text":"访问频繁 is article text, not a status"}}' });
  await response(network, 'article');
  assert.equal(risks.length, 2);
});

test('metadata-only capture does not fetch response bodies and malformed URL regexes fail before use', async () => {
  const { network, calls } = fixture();
  network.start({ match: ['/api/'], body: false });
  await response(network, 'a');
  assert.equal(network.list().records[0].ready, true);
  assert.equal(calls.length, 0);
  assert.throws(() => urlPatterns(['[']), error => error.code === 'INVALID_REQUEST');
});
