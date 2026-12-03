import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage } from '../extension/native-page.js';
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
