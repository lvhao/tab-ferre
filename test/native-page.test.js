import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { NativePage } from '../extension/native-page.js';
import { runSteps } from '../src/batch.js';
import { cdpFixture } from './cdp-fixture.js';

function fixture(context, html = '<button>Read</button><label>Query<input></label>', origin = 'https://fixture.test') {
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
const ax = (nodeId, kind, label, extra = {}) => ({
  nodeId:String(nodeId), role:{ value:kind }, name:{ value:label }, ignored:false, ...extra
});
const find = (snapshot, kind) => snapshot.nodes.find(node => node.role === kind);
const count = (cdp, method) => cdp.calls.filter(call => call.method === method).length;

test('snapshot uses native AX roles, names and states, omits values and unlinked child AX nodes, and compresses duplicate text', async context => {
  const f = fixture(context), backend = f.cdp.backend(f.win.document.querySelector('button'));
  f.cdp.tree = [
    ax('root','RootWebArea','Browser title',{ frameId:'frame-1', childIds:['ignored','frame','secret'] }),
    ax('ignored','generic','',{ ignored:true, childIds:['button'] }),
    ax('button','button','Native computed name',{ backendDOMNodeId:backend, childIds:['text'],
      value:{ value:'private-field-value' }, properties:[{ name:'expanded', value:{ value:false } }, { name:'pressed', value:{ value:'mixed' } }] }),
    ax('text','StaticText','Native computed name'),
    ax('frame','Iframe','Other frame',{ childIds:['child-root'] }),
    ax('child-root','RootWebArea','Child title',{ frameId:'frame-2', childIds:['child-text'] }),
    ax('child-text','StaticText','cross-origin-secret'),
    ax('secret','textbox','Hidden',{ ignored:true, backendDOMNodeId:999 })
  ];
  const snap = await f.page.snapshot(f.identity());
  assert.equal(snap.title,'Browser title');
  assert.deepEqual(snap.nodes.map(node => node.name),['Native computed name','Other frame']);
  assert.equal(find(snap,'button').expanded,false);
  assert.equal(find(snap,'button').pressed,'mixed');
  assert.equal(find(snap,'button').depth,0);
  assert.equal(snap.truncated,false);
  assert.doesNotMatch(JSON.stringify(snap),/private-field-value|cross-origin-secret|backendDOMNodeId/);
  assert.ok(f.cdp.calls.some(call => call.method === 'Accessibility.getFullAXTree' && call.args.frameId === 'frame-1'));
});

test('refs stay stable across snapshots, previews do not authorize new elements, and names invalidate old refs', async context => {
  const f = fixture(context);
  const first = await f.page.snapshot(f.identity());
  assert.deepEqual(await f.page.snapshot(f.identity()),first);
  const button = f.win.document.createElement('button');
  button.textContent = 'New'; f.win.document.body.append(button);
  const preview = await f.page.snapshot(f.identity(),false);
  const unissued = preview.nodes.find(node => node.name === 'New').ref;
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:unissued }),/Stale/);
  let clicks = 0;
  f.win.document.querySelector('button').onclick = () => clicks++;
  await f.page.act(f.identity(),'click',{ ref:find(first,'button').ref });
  assert.equal(clicks,1);
  f.win.document.querySelector('button').textContent = 'Changed';
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:find(first,'button').ref }),/Stale/);
  assert.notEqual(find(await f.page.snapshot(f.identity()),'button').ref,find(first,'button').ref);
});

test('full semantic names invalidate refs even when displayed names have the same truncated prefix', async context => {
  const f = fixture(context), button = f.win.document.querySelector('button');
  button.setAttribute('aria-label',`${'a'.repeat(240)}first`);
  const old = find(await f.page.snapshot(f.identity()),'button');
  button.setAttribute('aria-label',`${'a'.repeat(240)}second`);
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:old.ref }),/Stale/);
  const fresh = find(await f.page.snapshot(f.identity()),'button');
  assert.equal(fresh.name,old.name);
  assert.notEqual(fresh.ref,old.ref);
});

test('document changes, removed elements, disabled elements and new controllers reject previously issued refs', async context => {
  const f = fixture(context);
  const original = find(await f.page.snapshot(f.identity()),'button');
  f.win.document.querySelector('button').disabled = true;
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:original.ref }),/Stale/);
  f.win.document.querySelector('button').disabled = false;
  const nextController = new NativePage(f.cdp.send,f.verify,f.win.location.origin);
  const resumed = find(await nextController.snapshot(f.identity()),'button');
  assert.notEqual(resumed.ref,original.ref);
  await assert.rejects(nextController.act(f.identity(),'click',{ ref:original.ref }),/Stale/);
  f.win.document.querySelector('button').remove();
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:original.ref }),/Stale/);
  f.state.document = 'document-2';
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:original.ref }),/Stale/);
});

test('navigation during a snapshot rejects the mixed document', async context => {
  const f = fixture(context), send = f.cdp.send;
  const page = new NativePage(async (method,args) => {
    const result = await send(method,args);
    if (method === 'Accessibility.getFullAXTree') f.state.document = 'document-2';
    return result;
  },f.verify,f.win.location.origin);
  await assert.rejects(page.snapshot(f.identity()),/Document changed/);
});

test('snapshot output stays bounded and cyclic trees cannot authorize removed elements', async context => {
  const f = fixture(context);
  f.cdp.tree = [ax('root','RootWebArea','Fixture',{ frameId:'frame-1', childIds:Array.from({ length:700 },(_,i) => String(i)) }),
    ...Array.from({ length:700 },(_,i) => ax(i,'button',`Button ${i}`,{ backendDOMNodeId:i + 1 }))];
  const snap = await f.page.snapshot(f.identity());
  assert.equal(snap.nodes.length,600);
  assert.equal(snap.truncated,true);
  f.cdp.tree = [ax('root','RootWebArea','Fixture',{ frameId:'frame-1', childIds:['loop'] }),ax('loop','generic','',{ childIds:['root'] })];
  assert.equal((await f.page.snapshot(f.identity())).nodes.length,0);
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:snap.nodes[0].ref }),/Stale/);
});

test('snapshot frames=top skips child frame AX fetches and marks the iframe unavailable', async context => {
  const f = fixture(context);
  const frameEl = f.win.document.createElement('iframe');
  f.win.document.body.append(frameEl);
  f.cdp.tree = [
    ax('root','RootWebArea','Top',{ frameId:'frame-1', childIds:['frame'] }),
    ax('frame','Iframe','Child frame',{ backendDOMNodeId:f.cdp.backend(frameEl) })
  ];
  f.cdp.addFrame({
    id:'frame-2', parentId:'frame-1', url:'https://child.test', owner:frameEl,
    tree:[ax('child-root','RootWebArea','Child',{ frameId:'frame-2' })]
  });
  const snap = await f.page.snapshot(f.identity(), true, { frames:'top' });
  const calls = f.cdp.calls.filter(call => call.method === 'Accessibility.getFullAXTree');
  assert.deepEqual(calls.map(call => call.args.frameId), ['frame-1']);
  assert.equal(snap.nodes.find(node => node.role === 'Iframe').frameUnavailable, true);
});

test('a slow child frame is skipped instead of failing the whole snapshot', async context => {
  const f = fixture(context);
  const frameEl = f.win.document.createElement('iframe');
  f.win.document.body.append(frameEl);
  f.cdp.tree = [
    ax('root','RootWebArea','Top',{ frameId:'frame-1', childIds:['frame'] }),
    ax('frame','Iframe','Slow child',{ backendDOMNodeId:f.cdp.backend(frameEl) })
  ];
  f.cdp.addFrame({
    id:'frame-2', parentId:'frame-1', url:'https://slow.test', owner:frameEl,
    tree:[ax('child-root','RootWebArea','Slow',{ frameId:'frame-2' })]
  });
  const send = f.cdp.send;
  let slowCalls = 0;
  const page = new NativePage(async (method,args) => {
    if (method === 'Accessibility.getFullAXTree' && args.frameId === 'frame-2') {
      slowCalls++;
      return new Promise(() => {});
    }
    return send(method,args);
  }, f.verify, f.win.location.origin);
  const snap = await page.snapshot(f.identity(), true, { frameTimeout:250, frameBudget:1000 });
  assert.equal(snap.nodes.find(node => node.role === 'Iframe').frameUnavailable, true);
  assert.equal(slowCalls, 1);
});

test('click checks occlusion and form boundaries, and keeps cached handles after failures', async context => {
  const f = fixture(context,'<button>Read</button><div id="cover"></div><a href="https://other.test">Other</a><form action="https://other.test"><button>Submit</button></form><input type="file">');
  const snap = await f.page.snapshot(f.identity());
  let clicks = 0;
  f.win.document.querySelector('button').onclick = () => clicks++;
  f.cdp.hit = f.win.document.querySelector('#cover');
  f.cdp.calls.length = 0;
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:find(snap,'button').ref }),/covered/);
  assert.equal(clicks,0);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
  f.cdp.hit = undefined;
  await f.page.act(f.identity(),'click',{ ref:find(snap,'button').ref });
  assert.equal(clicks,1);
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:snap.nodes.find(node => node.name === 'Submit').ref }),/External form/);
  f.cdp.nativeInput = true;
  await assert.rejects(f.page.act(f.identity(),'click',{
    ref:snap.nodes.find(node => node.role === 'link' && node.name === 'Other').ref,button:'right'
  }),/External navigation/);
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:find(snap,'textbox').ref }),/File inputs/);
});

test('same-origin new-window links dispatch once in the current tab and restore their targets', async context => {
  const f = fixture(context,'<base target="_blank"><a href="/chat" target="_blank">Explicit</a><a href="/chat">Inherited</a><a href="/chat" target="chat-window">Named</a>');
  const snap = await f.page.snapshot(f.identity()), clicks = [];
  for (const link of f.win.document.querySelectorAll('a')) {
    const target = link.getAttribute('target');
    link.addEventListener('click', event => { event.preventDefault(); clicks.push([link.textContent,link.target]); });
    await f.page.act(f.identity(),'click',{ ref:snap.nodes.find(node => node.name === link.textContent).ref });
    assert.equal(link.getAttribute('target'),target);
  }
  assert.deepEqual(clicks,[['Explicit','_self'],['Inherited','_self'],['Named','_self']]);
});

test('empty JavaScript links trigger chat handlers without authorizing executable or external URLs', async context => {
  const f = fixture(context,`<a href="javascript:;" target="_blank">立即沟通</a>
    <a href="javascript:void(0)">Noop</a><a href="javascript:alert(1)">Script</a>
    <a href="https://other.test/chat" target="_blank">External</a><a href="/resume" download>Download</a>`);
  const snap = await f.page.snapshot(f.identity());
  let chats = 0;
  for (const link of f.win.document.querySelectorAll('a')) link.addEventListener('click',event => {
    event.preventDefault(); chats++;
  });
  for (const name of ['立即沟通','Noop'])
    await f.page.act(f.identity(),'click',{ ref:snap.nodes.find(node => node.name === name).ref });
  assert.equal(chats,2);
  for (const name of ['Script','External','Download'])
    await assert.rejects(f.page.act(f.identity(),'click',{ ref:snap.nodes.find(node => node.name === name).ref }),/External navigation or download/);
  assert.equal(chats,2);
});

test('same-origin new-window form submissions stay in the current tab and restore submitter attributes', async context => {
  const f = fixture(context,'<base target="_blank"><form action="/chat" target="chat-window"><button>Form target</button><button formtarget="_blank">Submitter target</button></form>');
  const snap = await f.page.snapshot(f.identity()), clicks = [];
  for (const button of f.win.document.querySelectorAll('button')) {
    const target = button.getAttribute('formtarget');
    button.addEventListener('click',event => { event.preventDefault(); clicks.push(button.formTarget); });
    await f.page.act(f.identity(),'click',{ ref:snap.nodes.find(node => node.name === button.textContent).ref });
    assert.equal(button.getAttribute('formtarget'),target);
    assert.equal(button.form.target,'chat-window');
  }
  assert.deepEqual(clicks,['_self','_self']);
});

test('click target overrides are restored on failure and preserve changes made by site handlers', async context => {
  const f = fixture(context,'<a href="/chat" target="_blank">Open</a>');
  const link = f.win.document.querySelector('a');
  const ref = find(await f.page.snapshot(f.identity()),'link').ref;
  const click = link.click;
  link.click = () => { throw new Error('Activation failed'); };
  await assert.rejects(f.page.act(f.identity(),'click',{ ref }),/Activation failed/);
  assert.equal(link.target,'_blank');
  link.click = click;
  link.addEventListener('click',event => { event.preventDefault(); link.target = 'site-chosen'; });
  await f.page.act(f.identity(),'click',{ ref });
  assert.equal(link.target,'site-chosen');
});

test('fill uses an isolated world, preserves background focus, dispatches events and reports rejected values', async context => {
  const f = fixture(context);
  const ref = find(await f.page.snapshot(f.identity()),'textbox').ref;
  const input = f.win.document.querySelector('input'), events = [];
  input.addEventListener('input',event => events.push([event.type,event.composed]));
  input.addEventListener('change',event => events.push([event.type,event.composed]));
  await f.page.act(f.identity(),'fill',{ ref,text:'中文 query' });
  assert.equal(input.value,'中文 query');
  assert.equal(f.win.document.activeElement,f.win.document.body);
  assert.deepEqual(events,[['input',true],['change',false]]);
  const resolve = f.cdp.calls.find(call => call.method === 'DOM.resolveNode');
  assert.equal(resolve.args.executionContextId,7);
  assert.ok(f.cdp.calls.some(call => call.method === 'Page.createIsolatedWorld' && !call.args.grantUniveralAccess));
  input.oninput = () => { input.value = 'Rejected'; };
  f.cdp.calls.length = 0;
  await assert.rejects(f.page.act(f.identity(),'fill',{ ref,text:'Desired' }),/did not persist/);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
});

test('sensitive inputs and readonly fields are refused, while disabled selects can still be inspected', async context => {
  const f = fixture(context,'<input type="password"><input autocomplete="one-time-code"><input readonly><select disabled><optgroup disabled><option value="bad">Bad</option></optgroup><option value="good">Good</option></select>');
  const snap = await f.page.snapshot(f.identity());
  const fields = snap.nodes.filter(node => node.role === 'textbox');
  for (const field of fields.slice(0,2)) await assert.rejects(f.page.act(f.identity(),'fill',{ ref:field.ref,text:'secret' }),/Sensitive/);
  await assert.rejects(f.page.act(f.identity(),'fill',{ ref:fields[2].ref,text:'secret' }),/not an editable/);
  const select = find(snap,'combobox');
  assert.equal(select.disabled,true);
  assert.equal(select.options[0].disabled,true);
  f.win.document.querySelector('select').disabled = false;
  await assert.rejects(f.page.act(f.identity(),'select',{ ref:select.ref,value:'bad' }),/Invalid option/);
  await f.page.act(f.identity(),'select',{ ref:select.ref,value:'good' });
  assert.equal(f.win.document.querySelector('select').value,'good');
});

test('snapshot includes URL, frame depth/options, and actions resolve refs in same-origin and cross-origin frames', async context => {
  const f = fixture(context,'<iframe title="Same"></iframe><iframe title="Cross"></iframe>');
  const same = new JSDOM('<title>Same child</title><button>Same action</button>', {
    url:'https://fixture.test/child', runScripts:'outside-only'
  });
  const cross = new JSDOM('<title>Cross child</title><button>Cross action</button><form action="https://elsewhere.test"><button>Blocked</button></form>', {
    url:'https://cross.test/child', runScripts:'outside-only'
  });
  context.after(() => { same.window.close(); cross.window.close(); });
  const [sameOwner,crossOwner] = f.win.document.querySelectorAll('iframe');
  f.cdp.addFrame({ id:'frame-2',url:'https://fixture.test/child',document:same.window.document,owner:sameOwner });
  f.cdp.addFrame({ id:'frame-3',url:'https://cross.test/child',document:cross.window.document,owner:crossOwner });
  const snap = await f.page.snapshot(f.identity());
  assert.equal(snap.url,'https://fixture.test/');
  const sameButton = snap.nodes.find(node => node.name === 'Same action');
  const crossButton = snap.nodes.find(node => node.name === 'Cross action');
  assert.equal(sameButton.frame,'frame-2');
  assert.equal(crossButton.frame,'frame-3');
  assert.equal(sameButton.depth,2);
  assert.equal(crossButton.depth,2);
  assert.ok(f.cdp.calls.some(call => call.method === 'Accessibility.getFullAXTree' && call.args.frameId === 'frame-3'));
  let sameClicks = 0, crossClicks = 0;
  same.window.document.querySelector('button').onclick = () => sameClicks++;
  cross.window.document.querySelector('button').onclick = () => crossClicks++;
  await f.page.act(f.identity(),'click',{ ref:sameButton.ref });
  await f.page.act(f.identity(),'click',{ ref:crossButton.ref });
  assert.equal(sameClicks,1);
  assert.equal(crossClicks,1);
  const resolves = f.cdp.calls.filter(call => call.method === 'DOM.resolveNode');
  assert.ok(resolves.some(call => call.args.executionContextId === 8));
  assert.ok(resolves.some(call => call.args.executionContextId === 9));
  const blocked = snap.nodes.find(node => node.name === 'Blocked');
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:blocked.ref }),/External form/);
  const compact = await f.page.snapshot(f.identity(),{ interactive:true,compact:true,depth:0 },false);
  assert.deepEqual(compact.nodes.map(node => node.name),['Same','Cross']);
  assert.equal(compact.nodes.some(node => node.name === 'Same action'),false);
  const sameFrame = snap.nodes.find(node => node.role === 'Iframe' && node.name === 'Same');
  assert.equal((await f.page.frame(f.identity(),{ ref:sameFrame.ref })).frame.id,'frame-2');
  const scoped = await f.page.snapshot(f.identity());
  assert.ok(scoped.nodes.some(node => node.name === 'Same action'));
  assert.ok(!scoped.nodes.some(node => node.name === 'Cross action'));
  assert.equal((await f.page.get(f.identity(),{ kind:'title' })).value,'Same child');
  assert.equal((await f.page.get(f.identity(),{ kind:'url' })).value,'https://fixture.test/child');
  assert.equal((await f.page.get(f.identity(),{ kind:'count',selector:'button' })).value,1);
  assert.equal((await f.page.is(f.identity(),{ state:'visible',ref:sameButton.ref })).value,true);
  assert.equal((await f.page.frame(f.identity(),{ main:true })).main,true);
  assert.ok((await f.page.snapshot(f.identity())).nodes.some(node => node.name === 'Cross action'));
});

test('pageInfo and fixed inspection return rendered text and non-secret element metadata', async context => {
  const f = fixture(context,`<p>Visible text</p><p style="display:none">Hidden text</p>
    <button aria-label="Public action">Public</button>
    <input aria-label="Public field" value="public value">
    <input aria-label="Secret field" type="password" value="top-secret">
    <input aria-label="File field" type="file">
    <input aria-label="Agree" type="checkbox" checked>
    <a href="https://user:pass@fixture.test/next">Next</a>`);
  const snap = await f.page.snapshot(f.identity());
  const scoped = await f.page.snapshot(f.identity(),{ selector:'button' },false);
  assert.ok(scoped.nodes.some(node => node.name === 'Public action'));
  assert.ok(!scoped.nodes.some(node => node.role === 'textbox'));
  const info = await f.page.pageInfo(f.identity());
  assert.equal(info.title,'Fixture');
  assert.equal(info.url,'https://fixture.test/');
  assert.match(info.text,/Visible text/);
  assert.doesNotMatch(info.text,/Hidden text/);
  const button = snap.nodes.find(node => node.name === 'Public action');
  const publicField = snap.nodes.find(node => node.name === 'Public field');
  const secretField = snap.nodes.find(node => node.name === 'Secret field');
  const fileField = snap.nodes.find(node => node.name === 'File field');
  const checkbox = snap.nodes.find(node => node.name === 'Agree');
  const link = find(snap,'link');
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'text' })).value,'Public');
  assert.match((await f.page.get(f.identity(),{ ref:button.ref,kind:'html' })).value,/aria-label="Public action"/);
  assert.equal((await f.page.inspect(f.identity(),{ ref:publicField.ref,kind:'value' })).value,'public value');
  assert.equal((await f.page.inspect(f.identity(),{ ref:checkbox.ref,kind:'checked' })).value,true);
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'enabled' })).value,true);
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'attr',attribute:'aria-label' })).value,'Public action');
  assert.equal((await f.page.inspect(f.identity(),{ ref:link.ref,kind:'attr',attribute:'href' })).value,'https://fixture.test/next');
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'styles',styles:['display','color'] })).value.display,'inline-block');
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'box' })).value.width,100);
  assert.equal((await f.page.get(f.identity(),{ selector:'button',kind:'text' })).value,'Public');
  assert.equal((await f.page.get(f.identity(),{ selector:'button',kind:'attr',attribute:'aria-label' })).value,'Public action');
  await assert.rejects(f.page.inspect(f.identity(),{ ref:secretField.ref,kind:'value' }),/Sensitive/);
  await assert.rejects(f.page.inspect(f.identity(),{ ref:secretField.ref,kind:'html' }),/Sensitive/);
  await assert.rejects(f.page.inspect(f.identity(),{ ref:fileField.ref,kind:'value' }),/Sensitive/);
  const main = find(snap,'main');
  const html = await f.page.inspect(f.identity(),{ ref:main.ref,kind:'html',maxLength:20000 });
  assert.doesNotMatch(html.value,/top-secret/);
  f.win.document.querySelector('button').style.display = 'none';
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'visibility' })).value.visible,false);
  f.win.document.querySelector('button').disabled = true;
  assert.equal((await f.page.inspect(f.identity(),{ ref:button.ref,kind:'enabled' })).value,false);
});

test('pageInfo prefers the browser innerText path when the DOM provides it', async context => {
  const f = fixture(context,'<p>Rendered text</p>');
  Object.defineProperty(f.win.HTMLElement.prototype,'innerText',{ configurable:true,get(){ return 'Browser text'; } });
  const info = await f.page.pageInfo(f.identity());
  assert.equal(info.text,'Browser text');
});

test('find filters cached role and name before validating refs against the browser', async context => {
  const f = fixture(context,Array.from({ length:24 },(_,index) => `<button>Button ${index}</button>`).join('') +
    '<button>Target</button>');
  await f.page.snapshot(f.identity());
  f.cdp.calls.length = 0;
  const found = await f.page.find(f.identity(),{ role:'button',name:'Target',exact:true });
  assert.equal(found.count,1);
  assert.equal(f.cdp.calls.filter(call => call.method === 'Accessibility.getPartialAXTree').length,1);
});

test('a find miss still reports stale refs instead of looking like an empty page', async context => {
  const f = fixture(context,'<button>Read</button>');
  await f.page.snapshot(f.identity());
  f.win.document.querySelector('button').textContent = 'Changed';
  await assert.rejects(f.page.find(f.identity(),{ role:'button',name:'Missing' }),/Stale/);
});

test('find and count resolve fixed semantic locators against current refs', async context => {
  const f = fixture(context,`<button aria-label="Save record">Save</button>
    <label>Email<input placeholder="you@example.test"></label>
    <img alt="Company logo"><div title="Help text" data-testid="status">Ready</div>`);
  await f.page.snapshot(f.identity());
  assert.equal((await f.page.find(f.identity(),{ role:'button',name:'Save record',exact:true })).count,1);
  assert.equal((await f.page.locator(f.identity(),{ role:'textbox',label:'Email' })).count,1);
  assert.equal((await f.page.find(f.identity(),{ placeholder:'you@example.test' })).count,1);
  assert.equal((await f.page.find(f.identity(),{ alt:'Company logo' })).count,1);
  assert.equal((await f.page.find(f.identity(),{ title:'Help text' })).count,1);
  assert.equal((await f.page.count(f.identity(),{ testid:'status' })),1);
  assert.equal((await f.page.find(f.identity(),{ text:'Ready',exact:true })).count,1);
  assert.equal((await f.page.find(f.identity(),{ role:'button',name:'save' })).count,1);
  assert.equal((await f.page.find(f.identity(),{ role:'button',name:'save',exact:true })).count,0);
});

test('fixed actions support type, double click, hover, focus, check, multi-select, scroll and drag', async context => {
  const f = fixture(context,`<input aria-label="Query" value="Hello"><input aria-label="Agree" type="checkbox">
    <select aria-label="Choices" multiple><option value="a">A</option><option value="b">B</option></select>
    <div role="button" aria-label="Double">Double</div><div role="button" aria-label="Hover">Hover</div>
    <div role="button" aria-label="Scroll">Scroll</div><div role="button" aria-label="Source" draggable="true">Source</div>
    <div role="button" aria-label="Target">Target</div>`);
  const snap = await f.page.snapshot(f.identity());
  const byName = label => snap.nodes.find(node => node.name === label);
  const input = f.win.document.querySelector('input'), events = [];
  input.addEventListener('input',() => events.push('input'));
  input.addEventListener('change',() => events.push('change'));
  input.setSelectionRange(input.value.length,input.value.length);
  await f.page.act(f.identity(),'type',{ ref:byName('Query').ref,text:' world' });
  assert.equal(input.value,'Hello world');
  assert.deepEqual(events,['input','change']);
  await f.page.act(f.identity(),'focus',{ ref:byName('Query').ref });
  assert.equal(f.win.document.activeElement,input);
  const checkbox = f.win.document.querySelector('input[type=checkbox]');
  await f.page.act(f.identity(),'check',{ ref:byName('Agree').ref });
  assert.equal(checkbox.checked,true);
  assert.equal((await f.page.inspect(f.identity(),{ ref:byName('Agree').ref,kind:'checked' })).value,true);
  await f.page.act(f.identity(),'uncheck',{ ref:byName('Agree').ref });
  assert.equal(checkbox.checked,false);
  await f.page.act(f.identity(),'multi-select',{ ref:byName('Choices').ref,values:['a','b'] });
  assert.deepEqual(Array.from(f.win.document.querySelector('select').selectedOptions,option => option.value),['a','b']);
  const double = f.win.document.querySelector('[aria-label=Double]');
  let clicks = 0, doubles = 0;
  double.addEventListener('click',() => clicks++);
  double.addEventListener('dblclick',() => doubles++);
  await f.page.act(f.identity(),'dblclick',{ ref:byName('Double').ref });
  assert.equal(clicks,2);
  assert.equal(doubles,1);
  const hover = f.win.document.querySelector('[aria-label=Hover]');
  let hovered = 0;
  hover.addEventListener('mouseover',() => hovered++);
  await f.page.act(f.identity(),'hover',{ ref:byName('Hover').ref });
  assert.equal(hovered,1);
  const scroll = f.win.document.querySelector('[aria-label=Scroll]');
  let scrolled = 0;
  scroll.scrollIntoView = () => scrolled++;
  await f.page.act(f.identity(),'scrollintoview',{ ref:byName('Scroll').ref });
  assert.equal(scrolled,1);
  const source = f.win.document.querySelector('[aria-label=Source]'), target = f.win.document.querySelector('[aria-label=Target]');
  const dragEvents = [];
  source.addEventListener('dragstart',() => dragEvents.push('start'));
  target.addEventListener('dragover',() => dragEvents.push('over'));
  target.addEventListener('drop',() => dragEvents.push('drop'));
  source.addEventListener('dragend',() => dragEvents.push('end'));
  await f.page.act(f.identity(),'drag',{ source:byName('Source').ref,target:byName('Target').ref });
  assert.deepEqual(dragEvents,['start','over','drop','end']);
  f.cdp.nativeInput = true;
  assert.equal((await f.page.act(f.identity(),'hover',{ ref:byName('Hover').ref })).native,true);
  assert.equal((await f.page.act(f.identity(),'dblclick',{ ref:byName('Double').ref })).native,true);
  assert.equal((await f.page.act(f.identity(),'click',{ ref:byName('Double').ref,button:'right',modifiers:'Shift' })).native,true);
  assert.equal((await f.page.act(f.identity(),'drag',{ source:byName('Source').ref,target:byName('Target').ref })).native,true);
  assert.equal(hovered,1);
  assert.equal(clicks,2);
  assert.ok(f.cdp.mouseEvents.some(event => event.type === 'mousePressed' && event.clickCount === 2));
  assert.ok(f.cdp.mouseEvents.some(event => event.type === 'mouseReleased' && event.buttons === 0));
  assert.ok(f.cdp.mouseEvents.some(event => event.type === 'mousePressed' && event.button === 'right' && event.modifiers === 8));
});

test('challenge pages stop the agent with CHALLENGE instead of returning data', async context => {
  const widget = fixture(context, '<div class="captcha-panel">verify</div><button>Read</button>');
  await assert.rejects(widget.page.snapshot(widget.identity()), error => error.code === 'CHALLENGE');
  await assert.rejects(widget.page.read(widget.identity()), error => {
    assert.equal(error.code, 'CHALLENGE');
    assert.equal(error.details.tier, 2);
    assert.ok(error.details.kinds.includes('captcha'));
    assert.match(error.details.origin, /^https?:\/\//);
    assert.match(error.details.detectedAt, /^\d{4}-\d\d-\d\dT/);
    // Details describe the obstacle, never the page content.
    assert.equal(error.details.text, undefined);
    assert.equal(error.details.title, undefined);
    return true;
  });

  const titled = fixture(context);
  titled.win.document.title = '安全验证';
  await assert.rejects(titled.page.status(titled.identity()), error => error.code === 'CHALLENGE');

  const wording = fixture(context, '<p>请按住滑块，拖动到最右边</p>');
  await assert.rejects(wording.page.read(wording.identity()), error => error.code === 'CHALLENGE');
  // Snapshot does not scan body text, so a page without URL, title or widget signals still works.
  assert.ok((await wording.page.snapshot(wording.identity())).nodes.length > 0);
});

test('hidden challenge widgets do not stop the agent', async context => {
  const hidden = fixture(context, [
    '<div class="captcha-panel" style="display:none">verify</div>',
    '<div class="g-recaptcha" hidden></div>',
    '<div id="nc_1_wrapper" style="visibility:hidden"></div>',
    '<button>Read</button>'
  ].join(''));
  assert.ok((await hidden.page.snapshot(hidden.identity())).nodes.length > 0);
  assert.equal((await hidden.page.read(hidden.identity())).url.includes('fixture'), true);
  assert.ok((await hidden.page.status(hidden.identity())).readyState);
});

test('visible reCAPTCHA badges and captcha help text are not challenges', async context => {
  const badge = fixture(context, [
    '<div class="grecaptcha-badge" style="width:256px;height:60px">',
    '<iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/anchor?ar=1"></iframe>',
    'protected by reCAPTCHA</div>',
    '<p>This guide explains how sites ask you to verify you are human and send a verification code.</p>',
    '<button>Read</button>'
  ].join(''));
  assert.ok((await badge.page.snapshot(badge.identity())).nodes.length > 0);
  assert.equal((await badge.page.read(badge.identity())).title, 'Fixture');
  assert.ok((await badge.page.status(badge.identity())).readyState);

  // A hidden v3 badge is equally passive.
  const hidden = fixture(context,
    '<div class="grecaptcha-badge" style="display:none">protected by reCAPTCHA</div>');
  assert.ok((await hidden.page.snapshot(hidden.identity())).nodes.length > 0);

  // A badge plus an actual rate-limit notice is tier 1, never the badge alone.
  const limited = fixture(context,
    '<div class="grecaptcha-badge" style="width:256px;height:60px">protected by reCAPTCHA</div>' +
    '<p>操作过于频繁，请稍后再试</p>');
  await assert.rejects(limited.page.read(limited.identity()), error => {
    assert.equal(error.code, 'CHALLENGE');
    assert.equal(error.details.tier, 1);
    assert.ok(error.details.kinds.includes('rate_limit'));
    return true;
  });
});

test('a challenge iframe outside a badge container is still detected', async context => {
  const f = fixture(context, [
    '<div class="grecaptcha-badge">protected by reCAPTCHA</div>',
    '<iframe src="https://www.google.com/recaptcha/api2/bframe?k=x" title="recaptcha challenge" ' +
      'style="width:400px;height:580px"></iframe>'
  ].join(''));
  await assert.rejects(f.page.read(f.identity()), error => {
    assert.equal(error.code, 'CHALLENGE');
    assert.equal(error.details.tier, 2);
    assert.ok(error.details.kinds.includes('captcha'));
    return true;
  });
});

test('the third identical rate-limit page escalates to a handoff', async context => {
  const f = fixture(context, '<p>操作过于频繁，请稍后再试</p>');
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(f.page.read(f.identity()), error => {
      assert.equal(error.code, 'CHALLENGE');
      assert.equal(error.details.tier, 1);
      assert.ok(error.details.kinds.includes('rate_limit'));
      return true;
    });
  await assert.rejects(f.page.read(f.identity()), error => {
    assert.equal(error.details.tier, 2);
    assert.ok(error.details.kinds.includes('rate_limit'));
    return true;
  });
  // A clean page resets the counter, so a working page never escalates.
  const clean = fixture(context);
  for (let attempt = 0; attempt < 4; attempt++)
    assert.ok((await clean.page.snapshot(clean.identity())).nodes.length >= 0);
});

test('a plain click prefers native pointer input and falls back to the DOM click', async context => {
  const f = fixture(context);
  const snap = await f.page.snapshot(f.identity());
  const button = find(snap,'button');
  let clicks = 0;
  f.win.document.querySelector('button').onclick = () => clicks++;
  f.cdp.nativeInput = true;
  const native = await f.page.act(f.identity(),'click',{ ref:button.ref });
  assert.equal(native.native,true);
  assert.equal(clicks,0);
  assert.ok(f.cdp.mouseEvents.some(event => event.type === 'mouseMoved'));
  assert.ok(f.cdp.mouseEvents.some(event => event.type === 'mousePressed' && event.clickCount === 1));
  f.cdp.nativeInput = false;
  const fallback = await f.page.act(f.identity(),'click',{ ref:button.ref });
  assert.equal(fallback.ok,true);
  assert.equal(clicks,1);
});

test('a stalled pointer dispatch falls back to the DOM click instead of wedging the action', async context => {
  const f = fixture(context);
  let clicks = 0;
  f.win.document.querySelector('button').onclick = () => clicks++;
  const send = f.cdp.send;
  const page = new NativePage((method, args) =>
    method === 'Input.dispatchMouseEvent' ? new Promise(() => {}) : send(method, args),
  f.verify, 'https://fixture.test', { inputMs:20 });
  const button = find(await page.snapshot(f.identity()),'button');
  const result = await page.act(f.identity(),'click',{ ref:button.ref });
  assert.equal(result.ok,true);
  assert.equal(result.native,undefined);
  assert.equal(clicks,1);
});

test('type falls back to the value setter when native key input is unavailable', async context => {
  const f = fixture(context, '<label>Query<input></label>');
  const snap = await f.page.snapshot(f.identity());
  const input = find(snap,'textbox');
  await f.page.act(f.identity(),'type',{ ref:input.ref, text:' more' });
  assert.equal(f.win.document.querySelector('input').value,' more');
  await f.page.act(f.identity(),'type',{ ref:input.ref, text:' text', humanize:false });
  assert.equal(f.win.document.querySelector('input').value,' more text');
});

test('high-risk origins use a curved pointer path, a random landing point and per-key fill', async context => {
  const f = fixture(context, '<label>Query<input></label><button>Send</button>', 'https://www.zhipin.com');
  const snap = await f.page.snapshot(f.identity());
  const button = find(snap,'button');
  f.cdp.nativeInput = true;
  const click = await f.page.act(f.identity(),'click',{ ref:button.ref });
  assert.equal(click.humanized,true);
  const moves = f.cdp.mouseEvents.filter(event => event.type === 'mouseMoved');
  assert.ok(moves.length >= 5, `expected a path, got ${moves.length} moves`);
  // The pointer starts away from the element instead of teleporting onto it.
  assert.ok(moves.some(event => event.x < 100 || event.x > 200 || event.y < 100 || event.y > 130));
  const press = f.cdp.mouseEvents.find(event => event.type === 'mousePressed');
  const release = f.cdp.mouseEvents.find(event => event.type === 'mouseReleased');
  // The landing point stays inside the element rather than at a fixed center.
  assert.ok(press.x >= 100 && press.x <= 200 && press.y >= 100 && press.y <= 130);
  assert.deepEqual({ x:press.x, y:press.y }, { x:release.x, y:release.y });

  f.cdp.nativeKeys = true;
  const filled = await f.page.act(f.identity(),'fill',{ ref:find(snap,'textbox').ref, text:'hello' });
  assert.equal(filled.humanized,true);
  assert.equal(f.win.document.querySelector('input').value,'hello');
  assert.equal(f.cdp.keyEvents.filter(event => event.type === 'keyDown').length, 5);

  // An explicit opt-out still gets the direct pointer path.
  f.cdp.mouseEvents.length = 0;
  const plain = await f.page.act(f.identity(),'click',{ ref:button.ref, humanize:false });
  assert.equal(plain.humanized, undefined);
  assert.equal(f.cdp.mouseEvents.filter(event => event.type === 'mouseMoved').length, 1);
});

test('repeated fills reuse the cached remote object instead of resolving it again', async context => {
  const f = fixture(context,'<label>Query<input></label>');
  const snap = await f.page.snapshot(f.identity());
  const ref = find(snap,'textbox').ref;
  f.cdp.calls.length = 0;
  await f.page.act(f.identity(),'fill',{ ref,text:'first' });
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),1);
  assert.equal(count(f.cdp,'Accessibility.getPartialAXTree'),1);
  await f.page.act(f.identity(),'fill',{ ref,text:'second' });
  assert.equal(f.win.document.querySelector('input').value,'second');
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),2);
  assert.equal(count(f.cdp,'Accessibility.getPartialAXTree'),2);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
});

test('a document change releases the cached object group and the next action resolves fresh', async context => {
  const f = fixture(context,'<label>Query<input></label>');
  let snap = await f.page.snapshot(f.identity());
  const ref = find(snap,'textbox').ref;
  await f.page.act(f.identity(),'fill',{ ref,text:'first' });
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
  f.state.document = 'document-2';
  await assert.rejects(f.page.act(f.identity(),'fill',{ ref,text:'second' }),/Stale or disabled ref/);
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),1);
  assert.match(f.cdp.calls.find(call => call.method === 'Runtime.releaseObjectGroup').args.objectGroup,/^tab-ferre-/);
  f.cdp.calls.length = 0;
  snap = await f.page.snapshot(f.identity());
  await f.page.act(f.identity(),'fill',{ ref:find(snap,'textbox').ref,text:'second' });
  assert.equal(f.win.document.querySelector('input').value,'second');
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
});

test('a removed element fails as stale before any element call', async context => {
  const f = fixture(context,'<button>Remove</button><button>Keep</button>');
  const snap = await f.page.snapshot(f.identity());
  f.win.document.querySelector('button').remove();
  f.cdp.calls.length = 0;
  await assert.rejects(f.page.act(f.identity(),'click',{ ref:snap.nodes.find(node => node.name === 'Remove').ref }),
    /Stale or disabled ref/);
  assert.equal(count(f.cdp,'Accessibility.getPartialAXTree'),1);
  assert.equal(count(f.cdp,'DOM.resolveNode'),0);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),0);
});

test('a lost remote object is re-resolved once and a second loss surfaces unchanged', async context => {
  const f = fixture(context,'<label>Query<input></label>');
  const snap = await f.page.snapshot(f.identity());
  const ref = find(snap,'textbox').ref;
  f.cdp.calls.length = 0;
  f.cdp.objectLosses = 1;
  await f.page.act(f.identity(),'fill',{ ref,text:'recovered' });
  assert.equal(f.win.document.querySelector('input').value,'recovered');
  assert.equal(count(f.cdp,'DOM.resolveNode'),2);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),2);
  f.cdp.calls.length = 0;
  f.cdp.objectLosses = 2;
  await assert.rejects(f.page.act(f.identity(),'fill',{ ref,text:'twice' }),/Could not find object with given id/);
  assert.equal(f.win.document.querySelector('input').value,'recovered');
  // The second attempt starts from the cache, so its loss costs one re-resolve, not two.
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),2);
});

test('for_each repeats a fill on one cached ref without resolving it again', async context => {
  const f = fixture(context,'<label>Query<input></label>');
  const snap = await f.page.snapshot(f.identity());
  assert.ok(find(snap,'textbox').ref);
  f.cdp.calls.length = 0;
  const call = (action, session, args) => {
    const result = action === 'snapshot' ? f.page.snapshot(session) : f.page.act(session, action, args);
    // The loop snapshots once; count only what the ten fills cost on top of that snapshot.
    if (action === 'snapshot') result.then(() => { f.cdp.calls.length = 0; });
    return result;
  };
  const outcome = await runSteps(call, f.identity(), [{
    action:'for_each',
    args:{ role:'textbox', steps:Array.from({ length:10 }, (_, index) => ({ action:'fill', args:{ text:`v${index}` } })) }
  }]);
  assert.equal(outcome.ok,true);
  assert.equal(f.win.document.querySelector('input').value,'v9');
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),10);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
});

test('click reuses one cached object for the safe check and the pointer path', async context => {
  const f = fixture(context,'<button>Read</button>');
  const snap = await f.page.snapshot(f.identity());
  f.cdp.nativeInput = true;
  f.cdp.calls.length = 0;
  const result = await f.page.act(f.identity(),'click',{ ref:find(snap,'button').ref });
  assert.equal(result.native,true);
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),2);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
  assert.equal(count(f.cdp,'Input.dispatchMouseEvent'),3);
});

test('drag keeps releasing its own handles and never touches the cache group', async context => {
  const f = fixture(context,`<div role="button" aria-label="Source" draggable="true">Source</div>
    <div role="button" aria-label="Target">Target</div>`);
  const snap = await f.page.snapshot(f.identity());
  const byName = label => snap.nodes.find(node => node.name === label);
  f.cdp.calls.length = 0;
  await f.page.act(f.identity(),'drag',{ source:byName('Source').ref,target:byName('Target').ref });
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),2);
  assert.equal(count(f.cdp,'DOM.resolveNode'),4);
  assert.equal(count(f.cdp,'Runtime.callFunctionOn'),3);
});

test('the object cache releases its group once it reaches MAX_OBJECTS', async context => {
  const f = fixture(context,Array.from({ length:300 },(_, index) => `<button>Button ${index}</button>`).join(''));
  const snap = await f.page.snapshot(f.identity());
  // Reuse the tree the snapshot already built; each action's partial lookup then only filters it.
  f.cdp.tree = (await f.cdp.send('Accessibility.getFullAXTree',{ frameId:'frame-1' })).nodes;
  const refs = snap.nodes.filter(node => node.role === 'button').map(node => node.ref);
  assert.equal(refs.length,300);
  const original = NativePage.MAX_OBJECTS;
  NativePage.MAX_OBJECTS = 256;
  context.after(() => { NativePage.MAX_OBJECTS = original; });
  f.cdp.calls.length = 0;
  for (const ref of refs.slice(0,256)) await f.page.act(f.identity(),'focus',{ ref });
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
  assert.equal(count(f.cdp,'DOM.resolveNode'),256);
  f.cdp.calls.length = 0;
  await f.page.act(f.identity(),'focus',{ ref:refs[256] });
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),1);
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  for (const ref of refs.slice(257)) await f.page.act(f.identity(),'focus',{ ref });
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),1);
  assert.equal(count(f.cdp,'DOM.resolveNode'),44);
});

test('subframe pointer actions reuse the frame owner handle instead of leaking one per click', async context => {
  const f = fixture(context,'<iframe title="Child"></iframe>');
  const child = new JSDOM('<button>Child click</button>', {
    url:'https://fixture.test/child', runScripts:'outside-only'
  });
  context.after(() => child.window.close());
  const owner = f.win.document.querySelector('iframe');
  f.cdp.addFrame({ id:'frame-2', url:'https://fixture.test/child', document:child.window.document, owner });
  const snap = await f.page.snapshot(f.identity());
  const button = snap.nodes.find(node => node.name === 'Child click');
  assert.equal(button.frame,'frame-2');
  f.cdp.nativeInput = true;
  f.cdp.calls.length = 0;
  for (let index = 0; index < 20; index++) await f.page.act(f.identity(),'click',{ ref:button.ref });
  // One handle for the snapshot ref and one for the owner iframe, reused across all clicks.
  assert.equal(count(f.cdp,'DOM.resolveNode'),2);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
  const resolves = f.cdp.calls.filter(call => call.method === 'DOM.resolveNode');
  assert.ok(resolves.every(call => call.args.objectGroup?.startsWith('tab-ferre-')));
  assert.ok(f.cdp.mouseEvents.length > 0);
});

test('frame owner handles count toward MAX_OBJECTS and cached hits do not release the group', async context => {
  const f = fixture(context,'<iframe title="Child"></iframe>');
  const child = new JSDOM('<button>One</button><button>Two</button>', {
    url:'https://fixture.test/child', runScripts:'outside-only'
  });
  context.after(() => child.window.close());
  const owner = f.win.document.querySelector('iframe');
  f.cdp.addFrame({ id:'frame-2', url:'https://fixture.test/child', document:child.window.document, owner });
  const snap = await f.page.snapshot(f.identity());
  const one = snap.nodes.find(node => node.name === 'One');
  const two = snap.nodes.find(node => node.name === 'Two');
  f.cdp.nativeInput = true;
  const original = NativePage.MAX_OBJECTS;
  NativePage.MAX_OBJECTS = 2;
  context.after(() => { NativePage.MAX_OBJECTS = original; });
  f.cdp.calls.length = 0;
  await f.page.act(f.identity(),'click',{ ref:one.ref });
  // The button ref and the uncached-owner entry each resolve once and both count.
  assert.equal(count(f.cdp,'DOM.resolveNode'),2);
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
  f.cdp.calls.length = 0;
  await f.page.act(f.identity(),'click',{ ref:one.ref });
  // Both are hits: at the cap a hit must still not pay a group release.
  assert.equal(count(f.cdp,'DOM.resolveNode'),0);
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),0);
  f.cdp.calls.length = 0;
  await f.page.act(f.identity(),'click',{ ref:two.ref });
  // The new ref misses at the cap, so the group releases and both handles resolve fresh.
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),1);
  assert.equal(count(f.cdp,'DOM.resolveNode'),2);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
});

test('a raced resolve miss counts every handle toward MAX_OBJECTS', async context => {
  const f = fixture(context,'<label>First<input></label><label>Second<input></label>');
  const send = f.cdp.send;
  let resolves = 0, open;
  const gate = new Promise(resolve => { open = resolve; });
  const page = new NativePage(async (method, args) => {
    if (method === 'DOM.resolveNode') {
      resolves++;
      if (resolves === 2) open();
      await gate;
    }
    return send(method, args);
  }, f.verify, f.win.location.origin);
  const snap = await page.snapshot(f.identity());
  const [first, second] = snap.nodes.filter(node => node.role === 'textbox');
  const original = NativePage.MAX_OBJECTS;
  NativePage.MAX_OBJECTS = 2;
  context.after(() => { NativePage.MAX_OBJECTS = original; });
  // Both calls miss before either remembers, so Chrome creates two distinct handles for one key.
  await Promise.allSettled([
    page.act(f.identity(),'focus',{ ref:first.ref }),
    page.act(f.identity(),'focus',{ ref:first.ref })
  ]);
  assert.equal(count(f.cdp,'DOM.resolveNode'),2);
  f.cdp.calls.length = 0;
  await page.act(f.identity(),'focus',{ ref:second.ref });
  // Both resolved handles count, so the cap triggers and the group releases once.
  assert.equal(count(f.cdp,'Runtime.releaseObjectGroup'),1);
  assert.equal(count(f.cdp,'DOM.resolveNode'),1);
  assert.equal(count(f.cdp,'Runtime.releaseObject'),0);
});

// --- upload -------------------------------------------------------------------
function uploadFixture(context, html) {
  const f = fixture(context, html);
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-native-upload-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name, bytes) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  return { ...f, file };
}
const uploadCall = f => f.cdp.calls.filter(call => call.method === 'DOM.setFileInputFiles');

test('AC-U2: upload sets a visible file input, fires change and reports the name and size', async context => {
  const f = uploadFixture(context, '<label>CV<input type="file"></label>');
  const input = f.win.document.querySelector('input');
  const events = [];
  input.addEventListener('input', () => events.push('input'));
  input.addEventListener('change', () => events.push('change'));
  const path = f.file('cv.pdf', 'resume');
  const snapNodes = (await f.page.snapshot(f.identity())).nodes;
  const ref = snapNodes.find(node => node.name === 'CV' && node.ref).ref;
  assert.deepEqual(await f.page.upload(f.identity(), { ref, files: [path] }), { files: 1 });
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(input.files.length, 1);
  assert.equal(input.files[0].name, 'cv.pdf');
  assert.equal(input.files[0].size, 6);
  assert.deepEqual(uploadCall(f).map(call => call.args.files), [[path]]);
  assert.equal(uploadCall(f)[0].args.backendNodeId, f.cdp.backend(input));
});

test('AC-U3: upload reaches a hidden file input by selector', async context => {
  const f = uploadFixture(context, '<input type="file" id="hidden" style="display:none"><button>Go</button>');
  const input = f.win.document.querySelector('#hidden');
  const path = f.file('scan.png', 'png');
  // A hidden input is not in the snapshot, so it can only be addressed by selector.
  const snap = await f.page.snapshot(f.identity());
  assert.ok(!snap.nodes.some(node => node.name === 'scan.png'));
  assert.deepEqual(await f.page.upload(f.identity(), { selector: '#hidden', files: [path] }), { files: 1 });
  assert.equal(input.files.length, 1);
  assert.equal(input.files[0].name, 'scan.png');
  assert.equal(uploadCall(f).length, 1);
});

test('AC-U4: upload refuses a non-file input and multiple files without the multiple attribute', async context => {
  const f = uploadFixture(context,
    '<label>Name<input></label><label>One<input type="file"></label><label>Many<input type="file" multiple></label>');
  const snap = await f.page.snapshot(f.identity());
  const ref = name => snap.nodes.find(node => node.name === name && node.ref).ref;
  const one = f.file('one.txt', '1');
  const two = f.file('two.txt', '22');
  const three = f.file('three.txt', '333');

  await assert.rejects(f.page.upload(f.identity(), { ref: ref('Name'), files: [one] }),
    error => error.code === 'NOT_FILE_INPUT');
  await assert.rejects(f.page.upload(f.identity(), { ref: ref('One'), files: [one, two] }),
    error => error.code === 'MULTIPLE_NOT_ALLOWED');
  await assert.rejects(f.page.upload(f.identity(), { selector: '#missing', files: [one] }),
    error => error.code === 'INVALID_SELECTOR');
  assert.equal(uploadCall(f).length, 0, 'a refused upload never reaches setFileInputFiles');

  assert.deepEqual(await f.page.upload(f.identity(), { ref: ref('Many'), files: [one, two, three] }),
    { files: 3 });
  const many = f.win.document.querySelectorAll('input[type=file]')[1];
  assert.equal(many.files.length, 3);
  assert.deepEqual([...many.files].map(file => file.name), ['one.txt', 'two.txt', 'three.txt']);
});
