import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage } from '../extension/native-page.js';
import { toolList } from '../src/mcp.js';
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

const card = index => `<section class="card"><a class="title" href="/note/${index}">Note ${index}</a>` +
  `<span class="author">Author ${index}</span><span class="likes">${index}00</span>` +
  `<span class="comments">${index}</span></section>`;
const fields = {
  title:{ selector:'a.title', kind:'text', maxChars:300 },
  href:{ selector:'a.title', kind:'attr', attribute:'href' },
  author:{ selector:'.author', kind:'text' },
  likes:{ selector:'.likes', kind:'text' },
  comments:{ selector:'.comments', kind:'text' }
};

test('extract reads 50 cards with five fields in one call', async context => {
  const f = fixture(context, Array.from({ length:50 }, (_, index) => card(index + 1)).join(''));
  // Page functions evaluate in the jsdom realm; normalize before deep equality.
  const result = JSON.parse(JSON.stringify(
    await f.page.extract(f.identity(), { root:'section.card', limit:50, fields })));
  assert.equal(result.ok, true);
  assert.equal(result.count, 50);
  assert.equal(result.truncated, false);
  assert.equal(result.rows.length, 50);
  assert.deepEqual(result.rows[0], {
    index:0, title:'Note 1', href:'https://fixture.test/note/1', author:'Author 1',
    likes:'100', comments:'1', missing:[], valid:true
  });
  assert.equal(result.rows[49].href, 'https://fixture.test/note/50');
  assert.equal(result.rows[49].title, 'Note 50');
  assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0);
  // Extraction only reads; it must not navigate or issue network traffic.
  assert.ok(!f.cdp.calls.some(call => /^Page\.navigate|^Network\./.test(call.method)));
});

test('extract bounds the whole call by limit instead of one limit per frame', async context => {
  const f = fixture(context, Array.from({ length:20 }, (_, index) => card(index + 1)).join(''));
  const frameEl = f.win.document.createElement('iframe');
  f.win.document.body.append(frameEl);
  const child = new JSDOM(`<title>Child</title><main>${Array.from({ length:20 }, (_, index) => card(index + 101)).join('')}</main>`, {
    url:'https://fixture.test/child', runScripts:'outside-only'
  });
  context.after(() => child.window.close());
  f.cdp.addFrame({
    id:'frame-2', parentId:'frame-1', url:'https://fixture.test/child',
    document:child.window.document, owner:frameEl
  });
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card', limit:5, frames:'all', fields
  })));
  assert.equal(result.rows.length, 5, 'limit applies to the whole call, not each frame');
  assert.deepEqual(result.rows.map(row => row.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(result.rows.map(row => row.title), ['Note 1', 'Note 2', 'Note 3', 'Note 4', 'Note 5']);
  assert.equal(result.truncated, true);
});

test('a missing field is null, missing lists it, and only required fields invalidate a row', async context => {
  const f = fixture(context, `<section class="card"><a class="title" href="/a">A</a><span class="likes">9</span></section>
    <section class="card"><a class="title" href="/b">B</a><span class="author">Bee</span></section>`);
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card', fields, required:['title', 'href']
  })));
  assert.equal(result.count, 2);
  assert.equal(result.rows[0].author, null);
  assert.deepEqual(result.rows[0].missing, ['author', 'comments']);
  assert.equal(result.rows[0].valid, true);
  assert.deepEqual(result.rows[1].missing, ['likes', 'comments']);
  const strict = await f.page.extract(f.identity(), { root:'section.card', fields, required:['author'] });
  assert.deepEqual(strict.rows.map(row => row.valid), [false, true]);
});

test('extract keeps only absolute HTTP(S) href/src and strips credentials', async context => {
  const f = fixture(context, Array.from({ length:5 }, () =>
    '<section class="card"><a class="target">x</a></section>').join('') +
    '<section class="card"><img class="target" alt="Pic"></section>');
  const anchors = [...f.win.document.querySelectorAll('a.target')];
  anchors[0].setAttribute('href', 'javascript:alert(1)');
  anchors[1].setAttribute('href', 'data:text/html,x');
  anchors[2].setAttribute('href', `https://user:${'pw'}@fixture.test/secret`);
  anchors[3].setAttribute('href', '/relative');
  anchors[4].setAttribute('href', `https://fixture.test/${'a'.repeat(2100)}`);
  f.win.document.querySelector('img').setAttribute('src', '/pic.png');
  const result = await f.page.extract(f.identity(), {
    root:'section.card',
    fields:{ href:{ selector:'.target', kind:'attr', attribute:'href' }, src:{ selector:'.target', kind:'attr', attribute:'src' } }
  });
  assert.equal(result.rows[0].href, null);
  assert.equal(result.rows[1].href, null);
  assert.equal(result.rows[2].href, 'https://fixture.test/secret');
  assert.equal(result.rows[3].href, 'https://fixture.test/relative');
  assert.equal(result.rows[4].href.length, 2048);
  assert.equal(result.rows[5].src, 'https://fixture.test/pic.png');
  assert.doesNotMatch(JSON.stringify(result), /javascript:|data:text|user:/);
});

test('extract refuses sensitive input content and non-allowlisted attributes', async context => {
  const f = fixture(context,
    '<section class="card"><input type="password" value="top-secret"><span class="label">Visible</span></section>');
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card',
    fields:{
      secret:{ selector:'input', kind:'text' },
      value:{ selector:'input', kind:'attr', attribute:'value' },
      label:{ selector:'.label', kind:'text' }
    }
  })));
  assert.equal(result.rows[0].secret, null);
  assert.equal(result.rows[0].value, null);
  assert.equal(result.rows[0].label, 'Visible');
  assert.deepEqual(result.rows[0].missing, ['secret', 'value']);
  assert.doesNotMatch(JSON.stringify(result), /top-secret/);
});

test('collapse whitespace, truncate at maxChars and read text from nested elements', async context => {
  const f = fixture(context,
    '<section class="card"><span class="v">  Hello\n\n  world  </span><div class="wrap"><b>Deep</b> text</div></section>');
  const result = await f.page.extract(f.identity(), {
    root:'section.card',
    fields:{
      short:{ selector:'.v', kind:'text', maxChars:8 },
      nested:{ selector:'.wrap', kind:'text' },
      self:{ selector:'section.card', kind:'text' }
    }
  });
  assert.equal(result.rows[0].short, 'Hello wo');
  assert.equal(result.rows[0].nested, 'Deep text');
  assert.equal(result.rows[0].self, 'Hello world Deep text');
});

test('extract bounds rows at 100 and fields at 10, and reports truncation', async context => {
  const f = fixture(context, Array.from({ length:120 }, (_, index) =>
    `<section class="card"><span class="v">${index}</span></section>`).join(''));
  const ten = Object.fromEntries(Array.from({ length:10 }, (_, index) =>
    [`f${index}`, { selector:'.v', kind:'text' }]));
  const result = await f.page.extract(f.identity(), { root:'section.card', limit:100, fields:ten });
  assert.equal(result.rows.length, 100);
  assert.equal(result.count, 100);
  assert.equal(result.truncated, true);
  assert.equal(Object.keys(result.rows[0]).length, 13, 'index plus ten fields plus missing and valid');
  const capped = await f.page.extract(f.identity(), { root:'section.card', limit:500, fields:ten });
  assert.equal(capped.rows.length, 100, 'the extension clamps a forged limit to its own bound');
  const eleven = { ...ten, extra:{ selector:'.v', kind:'text' } };
  const dropped = await f.page.extract(f.identity(), { root:'section.card', fields:eleven });
  assert.equal(Object.hasOwn(dropped.rows[0], 'extra'), false);
});

test('frames all shares one 100-row cap across frames', async context => {
  const cards = prefix => Array.from({ length:60 }, (_, index) =>
    `<section class="card"><span class="v">${prefix}-${index}</span></section>`).join('');
  const f = fixture(context, cards('top'));
  const frameEl = f.win.document.createElement('iframe');
  f.win.document.body.append(frameEl);
  const child = new JSDOM(cards('child'), { url:'https://fixture.test/child', runScripts:'outside-only' });
  context.after(() => child.window.close());
  f.cdp.addFrame({
    id:'frame-2', parentId:'frame-1', url:'https://fixture.test/child',
    document:child.window.document, owner:frameEl
  });
  const result = await f.page.extract(f.identity(), {
    root:'section.card', fields:{ v:{ selector:'.v', kind:'text' } }, frames:'all'
  });
  assert.equal(result.count, 100);
  assert.equal(result.rows.length, 100);
  assert.equal(result.rows[0].v, 'top-0');
  assert.equal(result.rows[60].v, 'child-0');
  assert.equal(result.rows[99].v, 'child-39');
  assert.equal(result.rows[99].index, 99);
  assert.equal(result.truncated, true);
});

test('extract treats plain OTP and payment inputs as sensitive but ordinary fields keep their values', async context => {
  const f = fixture(context, `<section class="card">
      <input id="otp-code" placeholder="6-digit code" title="otp-value" value="123456">
      <input name="card_number" title="card-value" value="4111111111111111">
      <input aria-label="安全码" title="cvc-value" value="999">
      <input name="cvv" title="cvv-value" value="737">
      <input name="coupon" title="SAVE10" value="coupon-value">
      <textarea name="notes">hello world</textarea>
    </section>`);
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card',
    fields:{
      otp:{ selector:'#otp-code', kind:'attr', attribute:'title' },
      card:{ selector:'input[name=card_number]', kind:'attr', attribute:'title' },
      cvc:{ selector:'input[name=cvv]', kind:'attr', attribute:'title' },
      coupon:{ selector:'input[name=coupon]', kind:'attr', attribute:'title' },
      notes:{ selector:'textarea[name=notes]', kind:'text' }
    }
  })));
  // Sensitive nodes never contribute a value, even for a harmless attribute.
  assert.equal(result.rows[0].otp, null);
  assert.equal(result.rows[0].card, null);
  assert.equal(result.rows[0].cvc, null);
  assert.deepEqual(result.rows[0].missing, ['otp', 'card', 'cvc']);
  // The hint heuristic must not swallow ordinary inputs or textareas.
  assert.equal(result.rows[0].coupon, 'SAVE10');
  assert.equal(result.rows[0].notes, 'hello world');
  assert.doesNotMatch(JSON.stringify(result), /123456|4111111111111111|737|999/);
});

test('extract redacts token and auth query parameters in href and src', async context => {
  const f = fixture(context, `<section class="card">
      <a class="note" href="https://www.xiaohongshu.com/explore/abc?xsec_token=tok-123&xsec_source=pc_feed">A</a>
      <img class="pic" alt="Pic" src="/pic.png?access_token=tok-456&size=large">
    </section>
    <section class="card">
      <a class="note" href="/b?sessionid=sess-789&api_key=key-000&q=keep">B</a>
      <img class="pic" alt="Pic2" src="https://cdn.test/i.png?XSRF-TOKEN=xsrf-1">
    </section>`);
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card',
    fields:{ href:{ selector:'.note', kind:'attr', attribute:'href' }, src:{ selector:'.pic', kind:'attr', attribute:'src' } }
  })));
  assert.equal(result.rows[0].href,
    'https://www.xiaohongshu.com/explore/abc?xsec_token=redacted&xsec_source=pc_feed');
  assert.equal(result.rows[0].src, 'https://fixture.test/pic.png?access_token=redacted&size=large');
  assert.equal(result.rows[1].href, 'https://fixture.test/b?sessionid=redacted&api_key=redacted&q=keep');
  assert.equal(result.rows[1].src, 'https://cdn.test/i.png?XSRF-TOKEN=redacted');
  assert.doesNotMatch(JSON.stringify(result), /tok-123|tok-456|sess-789|key-000|xsrf-1/);
});

test('redaction happens before the 2048 cut so no partial token remains', async context => {
  const tail = `https://fixture.test/${'a'.repeat(2100)}?xsec_token=tok-late`;
  const f = fixture(context, `<section class="card"><a class="note">x</a></section>`);
  f.win.document.querySelector('a.note').setAttribute('href', tail);
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card', fields:{ href:{ selector:'.note', kind:'attr', attribute:'href' } }
  })));
  assert.equal(result.rows[0].href.length, 2048);
  assert.doesNotMatch(result.rows[0].href, /tok-late/);
});

test('extract keeps non-credential query names verbatim while redacting credentials', async context => {
  // AC-16 through the extension's own sanitizer: a code/state/key-named parameter that is not
  // a whole-key credential must survive the extract path untouched.
  const f = fixture(context, `<section class="card">
      <a class="note" href="/a?statusCode=200&coupon_code=SAVE10&sessionCount=3&country_code=CN&sortKey=name">A</a>
    </section>
    <section class="card">
      <a class="note" href="/b?accesskey=TOK_ACCESS&code=TOK_CODE&state=TOK_STATE&q=keep">B</a>
    </section>`);
  const result = JSON.parse(JSON.stringify(await f.page.extract(f.identity(), {
    root:'section.card', fields:{ href:{ selector:'.note', kind:'attr', attribute:'href' } }
  })));
  assert.equal(result.rows[0].href,
    'https://fixture.test/a?statusCode=200&coupon_code=SAVE10&sessionCount=3&country_code=CN&sortKey=name');
  assert.equal(result.rows[1].href,
    'https://fixture.test/b?accesskey=redacted&code=redacted&state=redacted&q=keep');
  assert.doesNotMatch(JSON.stringify(result), /TOK_ACCESS|TOK_CODE|TOK_STATE/);
});

test('extract internal raw hrefs are returned only when the caller asks for them', async context => {
  const f = fixture(context,
    '<section class="card"><a class="note" href="/n/1?xsec_token=tok-raw">x</a></section>');
  const plain = await f.page.extract(f.identity(), {
    root:'section.card',
    fields:{ href:{ selector:'.note', kind:'attr', attribute:'href' } }
  });
  assert.equal(plain.rows[0].href, 'https://fixture.test/n/1?xsec_token=redacted');
  assert.equal('rawHrefs' in plain.rows[0], false);
  assert.doesNotMatch(JSON.stringify(plain), /tok-raw/);
  const internal = await f.page.extract(f.identity(), {
    root:'section.card', raw:['href'],
    fields:{ href:{ selector:'.note', kind:'attr', attribute:'href' } }
  });
  assert.equal(internal.rows[0].href, 'https://fixture.test/n/1?xsec_token=redacted');
  assert.equal(internal.rows[0].rawHrefs.href, 'https://fixture.test/n/1?xsec_token=tok-raw');
  // The raw sibling is host-only; the host strips it before any client or archive sees it.
});

test('raw hrefs stay aligned with rows when only some rows have a URL', async context => {
  const f = fixture(context, `<section class="card"><span class="t">No link</span></section>
    <section class="card"><a class="t" href="/n/2?xsec_token=tok-two">Two</a></section>`);
  const result = await f.page.extract(f.identity(), {
    root:'section.card', raw:['href'],
    fields:{ href:{ selector:'.t', kind:'attr', attribute:'href' } }
  });
  assert.equal(result.rows[0].href, null);
  assert.equal('rawHrefs' in result.rows[0], false, 'a row with no URL carries no raw sibling');
  assert.equal(result.rows[1].href, 'https://fixture.test/n/2?xsec_token=redacted');
  assert.equal(result.rows[1].rawHrefs.href, 'https://fixture.test/n/2?xsec_token=tok-two');
});

test('invalid selectors fail with INVALID_SELECTOR instead of running page code', async context => {
  const f = fixture(context, '<section class="card"><span class="v">1</span></section>');
  await assert.rejects(
    f.page.extract(f.identity(), { root:'section[', fields:{ v:{ selector:'.v', kind:'text' } } }),
    error => error.code === 'INVALID_SELECTOR' && /Invalid selector/.test(error.message)
  );
  await assert.rejects(
    f.page.extract(f.identity(), { root:'section.card', fields:{ v:{ selector:'span:::', kind:'text' } } }),
    error => error.code === 'INVALID_SELECTOR'
  );
});

test('extract reads the top frame by default and every frame on request', async context => {
  const f = fixture(context, '<section class="card"><span class="v">top</span></section>');
  const frameEl = f.win.document.createElement('iframe');
  f.win.document.body.append(frameEl);
  const child = new JSDOM('<section class="card"><span class="v">child</span></section>', {
    url:'https://fixture.test/child', runScripts:'outside-only'
  });
  context.after(() => child.window.close());
  f.cdp.addFrame({
    id:'frame-2', parentId:'frame-1', url:'https://fixture.test/child',
    document:child.window.document, owner:frameEl
  });
  const fieldTable = { v:{ selector:'.v', kind:'text' } };
  const top = await f.page.extract(f.identity(), { root:'section.card', fields:fieldTable });
  assert.deepEqual(top.rows.map(row => row.v), ['top']);
  const all = await f.page.extract(f.identity(), { root:'section.card', fields:fieldTable, frames:'all' });
  assert.deepEqual(all.rows.map(row => row.v), ['top', 'child']);
  assert.deepEqual(all.rows.map(row => row.index), [0, 1]);
  assert.equal(all.count, 2);
});

test('extract is exposed as an MCP tool in both profiles', () => {
  assert.ok(toolList('full').some(tool => tool.name === 'tab_ferre_extract'));
  assert.ok(toolList('core').some(tool => tool.name === 'tab_ferre_extract'));
});
