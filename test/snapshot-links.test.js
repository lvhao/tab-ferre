import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage, sanitizeUrl, sensitiveQueryParam } from '../extension/native-page.js';
import { cdpFixture } from './cdp-fixture.js';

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
  assert.equal(sanitizeUrl('https://a.test/p#/route?xsec_token=tok-route&state=ok'),
    'https://a.test/p#/route?xsec_token=redacted&state=ok');
  assert.equal(sanitizeUrl('https://a.test/p#section-2'), 'https://a.test/p#section-2');
  assert.equal(sanitizeUrl('https://a.test/p#q=keep'), 'https://a.test/p#q=keep');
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
