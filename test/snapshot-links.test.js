import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage, sanitizeUrl, sensitiveQueryParam, extensionRedactionKeys } from '../extension/native-page.js';
import { redactUrl, redactionKeys, sensitiveKey } from '../src/redact.js';
import { cdpFixture } from './cdp-fixture.js';
import { codeFor, codes } from '../extension/errors.js';

function fixture(context, html, origin = 'https://fixture.test') {
  const dom = new JSDOM(`<title>Fixture</title><main>${html}</main>`, { url:origin, runScripts:'outside-only' });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window), state = { document:'document-1' };
  const verify = async identity => {
    if (identity.document !== state.document) throw new Error('Document changed; take a fresh snapshot');
  };
  return {
    win:dom.window, cdp, state, verify,
    page:new NativePage(cdp.send, verify, dom.window.location.origin),
    identity:() => ({ document:state.document })
  };
}

test('snapshot include adds sanitized href/src to link and image nodes only', async context => {
  const f = fixture(context, `<a href="/one">One</a><a href="javascript:alert(1)">Script</a>
    <a href="data:text/html,x">Data</a><img alt="Pic" src="/pic.png"><button>Read</button>`);
  const credential = f.win.document.createElement('a');
  credential.textContent = 'Credential';
  credential.setAttribute('href', `https://user:${'pw'}@fixture.test/secret`);
  f.win.document.querySelector('main').append(credential);
  const plain = await f.page.snapshot(f.identity());
  assert.ok(plain.nodes.every(node => node.href === undefined && node.src === undefined));
  assert.equal(plain.linksTruncated, undefined);
  const snap = await f.page.snapshot(f.identity(), true, { include:['href', 'src'] });
  const byName = name => snap.nodes.find(node => node.name === name);
  assert.equal(byName('One').href, 'https://fixture.test/one');
  assert.equal('href' in byName('Script'), false, 'javascript: links are discarded');
  assert.equal('href' in byName('Data'), false, 'data: links are discarded');
  assert.equal(byName('Credential').href, 'https://fixture.test/secret', 'credentials are stripped');
  assert.equal(byName('Pic').src, 'https://fixture.test/pic.png');
  assert.equal('href' in byName('Pic'), false, 'images only get src');
  assert.equal('src' in byName('One'), false, 'links only get href');
  assert.equal(byName('Read').href, undefined);
  assert.doesNotMatch(JSON.stringify(snap), /javascript:|data:text|user:/);
  assert.ok(!f.cdp.calls.some(call => /^Network\.|^Page\.navigate/.test(call.method)),
    'href/src come from the DOM without new requests or navigation');
});

test('snapshot redacts token and auth query parameters on link href and image src', async context => {
  const f = fixture(context, `<a href="https://www.xiaohongshu.com/explore/abc?xsec_token=tok-1&xsec_source=pc_feed">Note</a>
    <img alt="Cover" src="https://cdn.test/c.jpg?access_token=tok-2&size=large">
    <a href="/plain?sessionid=tok-3&api_key=tok-4&q=keep">Plain</a>`);
  const snap = await f.page.snapshot(f.identity(), true, { include:['href', 'src'] });
  const byName = name => snap.nodes.find(node => node.name === name);
  assert.equal(byName('Note').href,
    'https://www.xiaohongshu.com/explore/abc?xsec_token=redacted&xsec_source=pc_feed');
  assert.equal(byName('Cover').src, 'https://cdn.test/c.jpg?access_token=redacted&size=large');
  assert.equal(byName('Plain').href, 'https://fixture.test/plain?sessionid=redacted&api_key=redacted&q=keep');
  assert.doesNotMatch(JSON.stringify(snap), /tok-1|tok-2|sess-9/);
});

test('image src strips credentials and drops javascript:/data: sources', async context => {
  const f = fixture(context, '<img alt="Cred" src="https://user:pw@cdn.test/a.png"><img alt="Script" src="javascript:alert(1)">' +
    '<img alt="Inline" src="data:image/png;base64,AAAA">');
  const snap = await f.page.snapshot(f.identity(), true, { include:['src'] });
  const byName = name => snap.nodes.find(node => node.name === name);
  assert.equal(byName('Cred').src, 'https://cdn.test/a.png');
  assert.equal('src' in byName('Script'), false);
  assert.equal('src' in byName('Inline'), false);
  assert.doesNotMatch(JSON.stringify(snap), /javascript:|data:image|user:/);
});

test('snapshot include redacts across frames and delta added/changed keep the redaction', async context => {
  const f = fixture(context, '<a href="/top?xsec_token=tok-top">Top</a>');
  const frameEl = f.win.document.createElement('iframe');
  f.win.document.body.append(frameEl);
  const child = new JSDOM('<a href="https://child.test/x?access_token=tok-child">Child</a>', {
    url:'https://fixture.test/child', runScripts:'outside-only'
  });
  context.after(() => child.window.close());
  f.cdp.addFrame({
    id:'frame-2', parentId:'frame-1', url:'https://fixture.test/child',
    document:child.window.document, owner:frameEl
  });
  const first = await f.page.snapshot(f.identity(), true, { include:['href'], frames:'all' });
  assert.equal(first.nodes.find(node => node.name === 'Top').href, 'https://fixture.test/top?xsec_token=redacted');
  assert.equal(first.nodes.find(node => node.name === 'Child').href, 'https://child.test/x?access_token=redacted');
  assert.doesNotMatch(JSON.stringify(first), /tok-top|tok-child/);
  // A later snapshot changes one link and adds another; both keep the redacted form.
  f.win.document.querySelector('a').setAttribute('href', '/top?xsec_token=tok-changed');
  f.win.document.querySelector('main').insertAdjacentHTML('beforeend',
    '<a href="/new?sessionid=tok-new">New</a>');
  const second = await f.page.snapshot(f.identity(), true, { include:['href'], frames:'top' });
  assert.equal(second.nodes.find(node => node.name === 'Top').href, 'https://fixture.test/top?xsec_token=redacted');
  assert.equal(second.nodes.find(node => node.name === 'New').href, 'https://fixture.test/new?sessionid=redacted');
  assert.doesNotMatch(JSON.stringify(second), /tok-changed|tok-new/);
});

test('the shared URL sanitizer is site-agnostic and redacts token-like parameter names', () => {
  for (const name of ['xsec_token', 'access_token', 'accessToken', 'XSRF-TOKEN', 'sessionid',
    'session_id', 'api_key', 'apiKey', 'sig', 'signature', 'client_secret', 'password', 'otp', 'jwt',
    'sid', 'PHPSESSID', 'connect.sid', '_csrf', 'csrf', 'code', 'authorization_code'])
    assert.equal(sensitiveQueryParam(name), true, `expected ${name} to be sensitive`);
  for (const name of ['q', 'page', 'noteId', 'xsec_source', 'timestamp', 'user_id', 'lang'])
    assert.equal(sensitiveQueryParam(name), false, `expected ${name} to be preserved`);
  assert.equal(sanitizeUrl('https://a.test/p?token=t&q=1'), 'https://a.test/p?token=redacted&q=1');
  assert.equal(sanitizeUrl('https://a.test/p?q=1'), 'https://a.test/p?q=1');
  assert.equal(sanitizeUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeUrl('data:text/html,x'), null);
  assert.equal(sanitizeUrl('not a url'), null);
});

test('hash fragments that look like query pairs get redacted without losing their route', () => {
  assert.equal(sanitizeUrl('https://a.test/p#access_token=tok-hash'),
    'https://a.test/p#access_token=redacted');
  // `state` is a whole-key credential (OAuth state) in the host contract, so the extension
  // redacts it too; the route prefix and an ordinary parameter stay intact.
  assert.equal(sanitizeUrl('https://a.test/p#/route?xsec_token=tok-route&state=ok&page=2'),
    'https://a.test/p#/route?xsec_token=redacted&state=redacted&page=2');
  assert.equal(sanitizeUrl('https://a.test/p#section-2'), 'https://a.test/p#section-2');
  assert.equal(sanitizeUrl('https://a.test/p#q=keep'), 'https://a.test/p#q=keep');
});

// The extension is a separate bundle and cannot import src/redact.js, so the two key lists
// drift unless something compares them. Two checks do that: the exported key arrays must be
// equal list by list, and every key in their union must get the same verdict from host
// `sensitiveKey` and extension `sensitiveQueryParam`. A key added on one side alone fails the
// first check; a key whose rule differs fails the second. The hand-written corpus below then
// pins the behaviour that matters to callers (URL shapes, metadata, plurals).
const redactedKeys = [
  'accesskey', 'access_key', 'accessKey', 'access%5Fkey', 'access_key_id', 'aws_access_key_id',
  'code', 'state', 'oauth_state', 'csrf', '_csrf', 'xsrf', 'XSRF-TOKEN', 'nonce', 'cvv', 'cvc',
  'totp', 'otp', 'passcode', 'privatekey', 'private_key', 'client_secret', 'secret',
  'token', 'tokens', 'xsec_token', 'access_token', 'accessToken', 'refresh_token', 'refresh_tokens',
  'api_key', 'apikey', 'apiKey', 'sig', 'signature', 'sessionid', 'PHPSESSID', 'session_id', 'sid',
  'connect.sid', 'session', 'key', 'sso', 'ticket', 'ticket_id', 'authorization', 'authorization_code',
  'auth_code', 'jwt', 'bearer', 'cookie', 'credential', 'credentials', 'password', 'passwd', 'pwd',
  'verification_code', 'mfa_code', 'security_code', 'token_value', 'token_hash', 'token_secret',
  'tokenKey', 'token[0]', 'access_token[0]', 'token_0', 'sids', 'apiKeys', 'accessTokens',
  'verification_codes', 'session_keys', 'ticket_ids', 'myaccesskey', 'x-api-key'
];
const preservedKeys = [
  'q', 'page', 'noteId', 'xsec_source', 'timestamp', 'user_id', 'lang', 'keep', 'note', 'next',
  'statusCode', 'status_code', 'coupon_code', 'country_code', 'zip_code', 'sortKey', 'sort_key',
  'sessionCount', 'session_count', 'status', 'estate', 'monkey', 'design', 'author', 'signal',
  'hasSecret', 'hasToken', 'tokenCount', 'tokenType', 'tokenExpiry', 'secretCount',
  'secretDetected', 'cookieCount', 'authStatus', 'sessionExpiresAt', 'sessions', 'codes', 'keys'
];

test('host and extension export identical key lists', () => {
  const lists = Object.keys(redactionKeys);
  assert.deepEqual(Object.keys(extensionRedactionKeys).sort(), [...lists].sort(),
    'both modules must export the same list names');
  for (const name of lists) {
    const host = redactionKeys[name], extension = extensionRedactionKeys[name];
    const missing = host.filter(value => !extension.includes(value));
    const extra = extension.filter(value => !host.includes(value));
    assert.deepEqual(
      { missing, extra },
      { missing: [], extra: [] },
      `${name} drifted: host-only ${JSON.stringify(missing)}, extension-only ${JSON.stringify(extra)}`
    );
  }
});

test('host and extension agree on every credential key and every preserved key', () => {
  // Every key either implementation names must get the same verdict from both.
  const union = new Set([...Object.values(redactionKeys).flat(), ...Object.values(extensionRedactionKeys).flat()]);
  for (const key of union) {
    assert.equal(sensitiveKey(key), sensitiveQueryParam(key),
      `host and extension disagree on the exported key ${key}`);
  }
  for (const key of redactedKeys) {
    const decoded = decodeURIComponent(key);
    assert.equal(sensitiveKey(decoded), true, `host must redact ${key}`);
    assert.equal(sensitiveQueryParam(decoded), true, `extension must redact ${key}`);
  }
  for (const key of preservedKeys) {
    const decoded = decodeURIComponent(key);
    assert.equal(sensitiveKey(decoded), false, `host must keep ${key}`);
    assert.equal(sensitiveQueryParam(decoded), false, `extension must keep ${key}`);
  }
});

test('host redactUrl and extension sanitizeUrl reach the same URL for the same input', () => {
  const urls = [
    'https://e.org/x?accesskey=TOK',
    'https://e.org/x?access_key=TOK&note=42',
    'https://e.org/x?accessKey=TOK',
    'https://e.org/x?access%5Fkey=TOK',
    'https://e.org/x?code=TOK&state=TOK&csrf=TOK&note=42',
    'https://e.org/x?statusCode=200&sortKey=name&coupon_code=SAVE10&sessionCount=3&country_code=CN',
    'https://e.org/x?design=ok&author=bob',
    'https://e.org/x#access_token=TOK&next=keep',
    'https://e.org/x#/route?code=TOK',
    'https://e.org/x#/route?code=TOK&q=keep',
    'https://e.org/x#/route/access_token=TOK',
    'https://e.org/x#/route/path',
    'https://e.org/x#foo=bar&token=TOK',
    'https://user:pw@e.org/x?token=TOK',
    'https://e.org/notes/TOK',
    'https://e.org/x?token=A&token=B',
    'https://e.org/x#/route?token=A&token=B',
    'https://e.org/x#section-2',
    'https://e.org/x#q=keep'
  ];
  for (const url of urls)
    assert.equal(sanitizeUrl(url), redactUrl(url), `the two sanitizers disagree on ${url}`);
  // AC-16: the preserved parameters survive verbatim in both implementations.
  for (const url of [urls[5], urls[6]]) {
    assert.doesNotMatch(redactUrl(url), /redacted/);
    assert.equal(sanitizeUrl(url), url);
  }
  // Seeds 12 and 17: accesskey is redacted; a fragment route keeps its path and loses the code.
  assert.equal(redactUrl('https://e.org/x?accesskey=TOK'), 'https://e.org/x?accesskey=redacted');
  assert.equal(sanitizeUrl('https://e.org/x?accesskey=TOK'), 'https://e.org/x?accesskey=redacted');
  assert.equal(redactUrl('https://e.org/x#/route?code=TOK'), 'https://e.org/x#/route?code=redacted');
  assert.equal(sanitizeUrl('https://e.org/x#/route?code=TOK'), 'https://e.org/x#/route?code=redacted');
  // A path-style fragment is not a query: both leave it alone rather than guess at a token
  // segment and corrupt the route. This is a contract decision, not an omission — the plan
  // lists `#/route/access_token=TOK` under "明确不覆盖" (§3.3.1) and assigns path-segment
  // tokens to C9's per-site path policy (§7.2). The pre-T4 extension encoded the whole hash
  // (`#%2Froute%2Faccess_token=redacted`), which broke the route; T5 documents this as a
  // known boundary.
  assert.equal(redactUrl('https://e.org/x#/route/access_token=TOK'), 'https://e.org/x#/route/access_token=TOK');
  assert.equal(sanitizeUrl('https://e.org/x#/route/access_token=TOK'), 'https://e.org/x#/route/access_token=TOK');
});

// AC-13: a repeated credential parameter keeps one pair per original pair. The extension used
// to fold names through a Set (one `token=...`), while the host appended every pair, so the
// two implementations returned different URLs for the same page.
test('AC-13: duplicate credential parameters stay as separate redacted pairs in both sanitizers', () => {
  for (const url of [
    'https://e.org/x?token=A&token=B',
    'https://e.org/x#/route?token=A&token=B'
  ]) {
    const host = redactUrl(url), extension = sanitizeUrl(url);
    assert.equal(extension, host, `the two sanitizers disagree on ${url}`);
    assert.equal((extension.match(/token=redacted/g) || []).length, 2,
      `expected two redacted pairs for ${url}`);
    assert.doesNotMatch(extension, /[?&]token=(?:A|B)(?:&|$)/);
  }
  // Pair order is preserved and non-sensitive duplicates are untouched.
  const mixed = 'https://e.org/x?q=1&q=2&token=A&token=B';
  assert.equal(sanitizeUrl(mixed), redactUrl(mixed));
  assert.equal(sanitizeUrl(mixed), 'https://e.org/x?q=1&q=2&token=redacted&token=redacted');
});

test('snapshot href/src stay within the 64 KiB budget and report linksTruncated', async context => {
  const anchors = Array.from({ length:40 }, (_, index) =>
    `<a href="/${index}-${'a'.repeat(2000)}">Note ${index}</a>`).join('');
  const f = fixture(context, anchors);
  const snap = await f.page.snapshot(f.identity(), true, { include:['href'] });
  const hrefs = snap.nodes.filter(node => typeof node.href === 'string').map(node => node.href);
  const total = hrefs.reduce((sum, value) => sum + value.length, 0);
  assert.ok(total <= 64 * 1024, `expected <= 64 KiB, got ${total}`);
  assert.ok(total > 64 * 1024 - 2100, 'the budget is filled before values are dropped');
  assert.equal(hrefs.length, 32);
  assert.equal(snap.linksTruncated, true);
  assert.ok(snap.nodes.filter(node => node.role === 'link' && node.href === undefined).length >= 8);
});

// AC3.1/AC3.4: one DOM.describeNode per ref replaces resolveNode+callFunctionOn+releaseObject.
// The counts are asserted, not just the values, so a regression back to the three-call path
// fails here even though every href would still be correct.
test('snapshot include costs one DOM.describeNode per link and leaves the plain snapshot at two', async context => {
  const anchors = Array.from({ length:200 }, (_, index) => `<a href="/n${index}">Note ${index}</a>`).join('');
  const f = fixture(context, anchors);
  const snap = await f.page.snapshot(f.identity(), true, { include:['href'] });
  assert.equal(snap.nodes.filter(node => typeof node.href === 'string').length, 200);
  assert.ok(f.cdp.calls.length <= 210, `expected <= 210 CDP calls, got ${f.cdp.calls.length}`);
  const described = f.cdp.calls.filter(call => call.method === 'DOM.describeNode');
  assert.equal(described.length, 200);
  // Anchored on the protocol, not on the fixture: DOM.getAttributes only accepts a frontend
  // `nodeId` (no backendNodeId), so passing the backend id we hold would be rejected with
  // -32602 by a real browser. The node has to be reached through describeNode's backendNodeId.
  assert.equal(f.cdp.calls.filter(call => call.method === 'DOM.getAttributes').length, 0,
    'DOM.getAttributes takes nodeId only; the backend id cannot be used there');
  for (const call of described) {
    assert.equal(typeof call.args.backendNodeId, 'number', 'describeNode is addressed by backendNodeId');
    assert.equal('nodeId' in call.args, false, 'no frontend nodeId round trip is needed');
  }
  assert.equal(f.cdp.calls.filter(call => call.method === 'DOM.resolveNode').length, 0,
    'no per-node resolveNode is left behind');
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.callFunctionOn').length, 1,
    'the only callFunctionOn is the challenge probe');
  // The page's `globalThis` handle outlives the snapshot, so there is nothing to release here.
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.releaseObject').length, 0);
  f.cdp.calls.length = 0;
  const plain = await f.page.snapshot(f.identity(), true, {});
  assert.equal(f.cdp.calls.length, 2, 'a same-document snapshot reuses the frame tree and the global handle');
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.evaluate').length, 0,
    'the cached globalThis handle saves the evaluate round trip');
  assert.ok(plain.nodes.every(node => node.href === undefined));
});

test('a document change drops the cached global handle instead of leaking it', async context => {
  const f = fixture(context, '<button>Read</button>');
  await f.page.snapshot(f.identity(), true, {});
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.evaluate').length, 1);
  f.cdp.calls.length = 0;
  f.state.document = 'document-2';
  await f.page.snapshot(f.identity(), true, {});
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.releaseObject').length, 1,
    'the handle belonged to the old context and is released, not leaked');
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.evaluate').length, 1,
    'the released handle is re-acquired on demand, once per context');
});

test('a context that dies before the call is reported as a document change', async context => {
  const f = fixture(context, '<button>Read</button>');
  let dead = false;
  const send = async (method, args) => {
    if (method === 'Runtime.evaluate' && args.expression === 'globalThis' && !dead) {
      dead = true;
      throw new Error('Cannot find context with specified id');
    }
    return f.cdp.send(method, args);
  };
  const page = new NativePage(send, f.verify, f.win.location.origin);
  await assert.rejects(page.snapshot(f.identity(), true, {}), error => {
    assert.match(error.message, /Document changed/);
    assert.equal(codeFor(error), codes.DOCUMENT_CHANGED, 'the caller is told to retake a snapshot');
    return true;
  });
});

test('a handle that keeps failing surfaces the error after one retry', async context => {
  const f = fixture(context, '<button>Read</button>');
  let attempts = 0;
  const send = async (method, args) => {
    if (method === 'Runtime.callFunctionOn') {
      attempts++;
      throw new Error('Could not find object with given id');
    }
    return f.cdp.send(method, args);
  };
  const page = new NativePage(send, f.verify, f.win.location.origin);
  await assert.rejects(page.snapshot(f.identity(), true, {}), /Document changed/);
  assert.equal(attempts, 2, 'bounded to one retry, not a loop');
});

test('a cached global handle that died with its context is resolved once more', async context => {
  const f = fixture(context, '<button>Read</button>');
  let failed = false, attempts = 0;
  const send = async (method, args) => {
    if (method === 'Runtime.callFunctionOn') attempts++;
    if (method === 'Runtime.callFunctionOn' && !failed) {
      failed = true;
      throw new Error('Protocol error (Runtime.callFunctionOn): Could not find object with given id');
    }
    return f.cdp.send(method, args);
  };
  const page = new NativePage(send, f.verify, f.win.location.origin);
  const snap = await page.snapshot(f.identity(), true, {});
  assert.ok(snap.nodes.some(node => node.name === 'Read'));
  assert.equal(f.cdp.calls.filter(call => call.method === 'Runtime.evaluate').length, 2,
    'the dead handle is replaced by a fresh globalThis, then the call is retried');
  assert.equal(attempts, 2, 'the failed call is retried once, not reported to the caller');
});

// The fixture must answer like the browser, not like the implementation. Chrome's generated
// bindings reject DOM.getAttributes without the mandatory nodeId, so the fixture does too;
// this pins that so a future change cannot quietly widen it to accept backendNodeId and let a
// broken call pass. Same for describeNode, which does accept backendNodeId.
test('the CDP fixture answers DOM.getAttributes and DOM.describeNode like the protocol', async context => {
  const f = fixture(context, '<a href="/one">One</a>');
  const backend = f.cdp.backend(f.win.document.querySelector('a'));
  await assert.rejects(f.cdp.send('DOM.getAttributes', { backendNodeId:backend }),
    error => error.code === -32602 && /params\.nodeId/.test(error.data));
  const { attributes } = await f.cdp.send('DOM.getAttributes', { nodeId:`node-${backend}` });
  assert.deepEqual(attributes, ['href', '/one']);
  const { node } = await f.cdp.send('DOM.describeNode', { backendNodeId:backend });
  assert.equal(node.backendNodeId, backend);
  assert.deepEqual(node.attributes, ['href', '/one']);
  await assert.rejects(f.cdp.send('DOM.describeNode', {}),
    error => error.code === -32602 && /params\.backendNodeId/.test(error.data));
});

// AC3.3 plus the failure row of the matrix: a ref whose backend node is gone makes
// DOM.describeNode throw. That node gets no href key at all and its siblings are unaffected;
// the rest of the page, including a later image src, is still filled in.
test('a node removed after the snapshot is skipped without affecting the other links', async context => {
  const f = fixture(context, `<a href="/keep">Keep</a><a href="/gone">Gone</a><a href="#frag">Frag</a>
    <img alt="Pic" src="/pic.png">`);
  const removed = f.win.document.querySelector('a[href="/gone"]');
  const backend = f.cdp.backend(removed);
  const send = f.cdp.send;
  f.cdp.send = async (method, args) => {
    if (method === 'DOM.describeNode' && args.backendNodeId === backend) throw new Error('Could not find node');
    return send(method, args);
  };
  const page = new NativePage(f.cdp.send, f.verify, f.win.location.origin);
  const snap = await page.snapshot(f.identity(), true, { include:['href', 'src'] });
  const byName = name => snap.nodes.find(node => node.name === name);
  assert.equal('href' in byName('Gone'), false, 'a removed node gets no href key, not undefined');
  assert.equal(byName('Keep').href, 'https://fixture.test/keep');
  assert.equal(byName('Frag').href, 'https://fixture.test/#frag', 'a bare fragment keeps the page path');
  assert.equal(byName('Pic').src, 'https://fixture.test/pic.png');
  assert.equal(snap.linksTruncated, undefined);
});

// The role split decides which attribute is read, so a page with both kinds asks each node
// for exactly one attribute: links never read src and images never read href.
test('include=[href,src] reads one attribute per node by role', async context => {
  const f = fixture(context, `<a href="/link" src="/not-read">Link</a>
    <img alt="Image" src="/image.png" href="/not-read-either"><a>No href</a>`);
  const snap = await f.page.snapshot(f.identity(), true, { include:['href', 'src'] });
  const byName = name => snap.nodes.find(node => node.name === name);
  assert.equal(byName('Link').href, 'https://fixture.test/link');
  assert.equal('src' in byName('Link'), false);
  assert.equal(byName('Image').src, 'https://fixture.test/image.png');
  assert.equal('href' in byName('Image'), false);
  assert.equal('href' in byName('No href'), false);
  const asked = f.cdp.calls.filter(call => call.method === 'DOM.describeNode' && call.args.backendNodeId);
  assert.equal(asked.length, 3, 'one call per ref, including the anchor without href');
  assert.equal(new Set(asked.map(call => call.args.backendNodeId)).size, 3, 'each ref is read once');
});

// The old in-page `inspect attr` refused href/src on password, one-time-code, cc-* and file
// inputs. Reading attributes over CDP must keep that boundary, or `include` becomes a way
// around the human-control rule that `get value` still enforces.
test('protected inputs keep their href/src behind human control', async context => {
  const f = fixture(context, `
    <input type="password" role="link" aria-label="Password link" href="/reset/secret">
    <input type="file" role="link" aria-label="Upload" href="/upload-target">
    <input autocomplete="one-time-code" role="link" aria-label="OTP link" href="/otp">
    <input autocomplete="cc-number" role="image" aria-label="Card image" src="/card.png">
    <a href="/ordinary">Ordinary</a><img alt="OrdinaryImg" src="/pic.png">`);
  const snap = await f.page.snapshot(f.identity(), true, { include:['href', 'src'] });
  const byName = name => snap.nodes.find(node => node.name === name);
  for (const name of ['Password link', 'Upload', 'OTP link'])
    assert.equal(byName(name)?.href, undefined, `${name} must not leak href`);
  assert.equal(byName('Card image')?.src, undefined, 'cc-* fields must not leak src');
  assert.equal(byName('Ordinary').href, 'https://fixture.test/ordinary');
  assert.equal(byName('OrdinaryImg').src, 'https://fixture.test/pic.png');
});
