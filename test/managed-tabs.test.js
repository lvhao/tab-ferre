import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManagedTabs } from '../extension/managed-tabs.js';
import { NativePage } from '../extension/native-page.js';
import { chromeFixture } from './chrome-fixture.js';

async function fixture(context, options = {}) {
  const host = chromeFixture({ downloads:options.downloads !== false }), events = [], connection = { online:true };
  await host.chrome.storage.local.set({ config:{ port:17373 } });
  const tabs = new ManagedTabs(host.chrome,{ notify:event => events.push(event), connected:() => connection.online }, options);
  host.chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type !== 'title-changed') return;
    tabs.updateTitle(msg, sender).then(updated => respond({ updated }), error => respond({ error:error.message }));
    return true;
  });
  context.after(async () => {
    connection.online = false;
    for (const tab of host.tabs.values()) tab.cdp?.resumeAction?.();
    await tabs.handoffAll();
    await host.close();
  });
  await tabs.execute('first','open',{ url:'https://fixture.test' });
  return { host, events, connection, tabs, browserTab:[...host.tabs.values()][0] };
}
const field = snapshot => snapshot.nodes.find(node => node.role === 'textbox').ref;
const switchMode = (tabs, host, tab, session, expected) => tabs.switchControl(
  { type:'switch', session, expected },
  { id:host.chrome.runtime.id, tab, url:tab.url, frameId:0 }
);
async function until(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve,5)); }
  throw new Error('Managed tab did not settle');
}

test('tab interface owns attachment, issued refs and close cleanup', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  assert.equal(host.attached.size,1);
  await tabs.execute('first','fill',{ ref:field(snapshot),text:'Issued ref remains valid' });
  assert.equal(browserTab.dom.window.document.querySelector('input').value,'Issued ref remains valid');
  assert.equal(browserTab.dom.window.document.documentElement.lastElementChild.style.visibility,'');
  assert.deepEqual(host.focus,[]);
  assert.deepEqual(await tabs.execute('first','close'),{ mode:'closed' });
  assert.deepEqual(await tabs.inventory(),[]);
  assert.equal(host.attached.size,0);
  await assert.rejects(tabs.execute('first','snapshot'),/No such managed tab/);
});

test('extract and snapshot href/src run through the tab interface with tokens redacted', async context => {
  const { tabs,browserTab } = await fixture(context);
  const { document } = browserTab.dom.window;
  document.querySelector('main').insertAdjacentHTML('beforeend',
    '<a href="/one?xsec_token=tok-tab">One</a><img alt="Pic" src="/pic.png?access_token=tok-img">');
  const snapshot = await tabs.execute('first','snapshot',{ include:['href', 'src'] });
  assert.equal(snapshot.nodes.find(node => node.role === 'link').href,
    'https://fixture.test/one?xsec_token=redacted');
  assert.equal(snapshot.nodes.find(node => node.role === 'image').src,
    'https://fixture.test/pic.png?access_token=redacted');
  assert.doesNotMatch(JSON.stringify(snapshot), /tok-tab|tok-img/);
  const extracted = await tabs.execute('first','extract',{
    root:'main',
    fields:{ heading:{ selector:'h1', kind:'text' }, action:{ selector:'button', kind:'text' } }
  });
  assert.equal(extracted.ok, true);
  assert.equal(extracted.count, 1);
  assert.equal(extracted.rows[0].index, 0);
  assert.equal(extracted.rows[0].heading, 'Research desk');
  assert.equal(extracted.rows[0].action, 'Read');
  assert.equal(extracted.rows[0].valid, true);
  assert.deepEqual([...extracted.rows[0].missing], []);
  const internal = await tabs.execute('first','extract',{
    root:'main', raw:['href'],
    fields:{ href:{ selector:'a', kind:'attr', attribute:'href' } }
  });
  assert.equal(internal.rows[0].href, 'https://fixture.test/one?xsec_token=redacted');
  assert.equal(internal.rows[0].rawHrefs.href, 'https://fixture.test/one?xsec_token=tok-tab');
});

test('round groups title and share their Chrome tab group', async context => {
  const { tabs,host } = await fixture(context);
  const opened = await tabs.execute('second','open',{ url:'https://fixture.test/second', group:'round-a', title:'🐛 修复登录', window:1 });
  assert.equal(opened.windowId, 1);
  assert.ok(opened.groupId >= 0);
  await tabs.execute('third','open',{ url:'https://fixture.test/third', group:'round-a', title:'🐛 修复登录' });
  await tabs.execute('fourth','open',{ url:'https://fixture.test/fourth', group:'round-b', title:'📊 整理数据' });
  const tabFor = path => [...host.tabs.values()].find(tab => tab.url === `https://fixture.test${path}`);
  assert.equal(tabFor('/second').groupId, tabFor('/third').groupId);
  assert.notEqual(tabFor('/second').groupId, tabFor('/fourth').groupId);
  assert.notEqual(tabFor('/second').groupId, tabFor('/').groupId);
  assert.deepEqual(host.groups.filter(group => group.title).map(group => group.title),
    ['✨️ TabFerre 👉', '✨️ 🐛 修复登录', '✨️ 📊 整理数据']);
  assert.ok(host.groups.filter(group => group.title).every(group => group.collapsed === true));
  await tabs.execute('fourth','handoff');
  await tabs.execute('fourth','ungroup');
  assert.equal(tabFor('/fourth').groupId, -1);
  assert.deepEqual(await tabs.inventory(), [
    { id:'first', mode:'agent' }, { id:'second', mode:'agent' },
    { id:'third', mode:'agent' }, { id:'fourth', mode:'human' }
  ]);
});

test('handoff marks and expands the round group, and hand-back restores it', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const group = browserTab.groupId;
  const current = async () => await host.chrome.tabGroups.get(group);
  await tabs.execute('second','open',{ url:'https://fixture.test/second' });
  assert.equal((await current()).collapsed, true);
  await tabs.execute('first','handoff');
  const warned = await current();
  assert.equal(warned.collapsed, false);
  assert.equal(warned.color, 'orange');
  assert.match(warned.title, /✋ 需要人工/);
  const texts = host.badge.filter(item => item.kind === 'text').map(item => item.text);
  assert.ok(texts.includes('✋'));
  await switchMode(tabs,host,browserTab,'first','human');
  const restored = await current();
  assert.equal(restored.collapsed, true);
  assert.equal(restored.color, 'green');
  assert.match(restored.title, /^✨/);
  assert.doesNotMatch(restored.title, /需要人工/);
  assert.equal(host.badge.filter(item => item.kind === 'text').at(-1).text, '');
});

test('a challenge page hands the tab to the human immediately', async context => {
  const { tabs,host,browserTab,events } = await fixture(context);
  const challenge = browserTab.dom.window.document.createElement('div');
  challenge.className = 'captcha-panel';
  challenge.textContent = 'verify';
  browserTab.dom.window.document.body.append(challenge);
  await assert.rejects(tabs.execute('first','snapshot'), error =>
    error.code === 'CHALLENGE' && /handed off to the human/.test(error.message));
  assert.deepEqual(await tabs.inventory(), [{ id:'first', mode:'human' }]);
  assert.ok(events.some(event => event.session === 'first' && event.mode === 'human'));
  const group = await host.chrome.tabGroups.get(browserTab.groupId);
  assert.equal(group.collapsed, false);
  assert.equal(group.color, 'orange');
  assert.match(group.title, /✋ 需要人工/);
  // Control stays with the person until they hand the tab back.
  await assert.rejects(tabs.execute('first','snapshot'), error => error.code === 'HUMAN_CONTROL');
  challenge.remove();
  await switchMode(tabs,host,browserTab,'first','human');
  await tabs.execute('first','snapshot');
  assert.deepEqual(await tabs.inventory(), [{ id:'first', mode:'agent' }]);
});

test('emulation snapshot challenges stop input and hand the tab to the human', async context => {
  const { tabs,host,browserTab,events } = await fixture(context);
  const challenge = browserTab.dom.window.document.createElement('div');
  challenge.className = 'captcha-panel';
  browserTab.dom.window.document.body.append(challenge);
  await assert.rejects(tabs.execute('first','set',{ setting:'media',value:'dark' }),
    error => error.code === 'CHALLENGE');
  assert.deepEqual(await tabs.inventory(), [{ id:'first',mode:'human' }]);
  assert.ok(events.some(event => event.session === 'first' && event.mode === 'human'));
  assert.equal(host.attached.has(browserTab.id), false);
  const document = await host.chrome.tabs.sendMessage(browserTab.id, {
    type:'page',origin:'https://fixture.test',session:'first',action:'document',args:{}
  });
  assert.match(document.error, /not under agent control/);
  const inputs = host.inputs.length;
  await assert.rejects(tabs.execute('first','press',{ key:'Escape' }),
    error => error.code === 'HUMAN_CONTROL');
  assert.equal(host.inputs.length, inputs);
});

test('new-tab URL challenges stop input and hand the tab to the human', async context => {
  const { tabs,host,browserTab,events } = await fixture(context);
  const { document } = browserTab.dom.window;
  const link = document.createElement('a');
  link.href = 'https://fixture.test/detail';
  link.textContent = 'Detail';
  document.body.append(link);
  const ref = (await tabs.execute('first','snapshot')).nodes.find(node => node.role === 'link').ref;
  const challenge = document.createElement('div');
  challenge.className = 'captcha-panel';
  document.body.append(challenge);
  await assert.rejects(tabs.execute('first','click',{ ref,new_tab:true }),
    error => error.code === 'CHALLENGE');
  assert.deepEqual(await tabs.inventory(), [{ id:'first',mode:'human' }]);
  assert.ok(events.some(event => event.session === 'first' && event.mode === 'human'));
  assert.equal(host.attached.has(browserTab.id), false);
  const state = await host.chrome.tabs.sendMessage(browserTab.id, {
    type:'page',origin:'https://fixture.test',session:'first',action:'document',args:{}
  });
  assert.match(state.error, /not under agent control/);
  const inputs = host.inputs.length;
  await assert.rejects(tabs.execute('first','press',{ key:'Escape' }),
    error => error.code === 'HUMAN_CONTROL');
  assert.equal(host.inputs.length, inputs);
});

test('a challenge hands off after capture cleanup exhausts the command deadline', async context => {
  const { tabs,host,browserTab,events } = await fixture(context, { timeouts:{ heavy:250 } });
  const challenge = browserTab.dom.window.document.createElement('div');
  challenge.className = 'captcha-panel';
  browserTab.dom.window.document.body.append(challenge);
  const send = host.chrome.tabs.sendMessage;
  let delay = true;
  host.chrome.tabs.sendMessage = async (id,message,options) => {
    if (delay && message.action === 'capture-end') {
      delay = false;
      await new Promise(resolve => setTimeout(resolve,450));
    }
    return send(id,message,options);
  };
  context.after(() => { host.chrome.tabs.sendMessage = send; });
  const snapshot = assert.rejects(tabs.execute('first','snapshot'), error =>
    error.code === 'CHALLENGE' && /handed off to the human/.test(error.message));
  const queuedInput = assert.rejects(tabs.execute('first','press',{ key:'Escape' }),
    error => error.code === 'HUMAN_CONTROL');
  await Promise.all([snapshot,queuedInput]);
  assert.deepEqual(await tabs.inventory(), [{ id:'first',mode:'human' }]);
  assert.ok(events.some(event => event.session === 'first' && event.mode === 'human'));
  assert.equal(host.attached.has(browserTab.id), false, 'the actual debugger must be detached');
  assert.equal(browserTab.shadow.querySelector('.dock').dataset.mode, 'human');
  assert.equal(browserTab.shadow.querySelector('button').textContent, '交还 Agent');
  const state = await send(browserTab.id, {
    type:'page',origin:'https://fixture.test',session:'first',action:'document',args:{}
  });
  assert.match(state.error, /not under agent control/);
  const inputs = host.inputs.length;
  await assert.rejects(tabs.execute('first','press',{ key:'Escape' }),
    error => error.code === 'HUMAN_CONTROL');
  assert.equal(host.inputs.length, inputs);
  challenge.remove();
  await switchMode(tabs,host,browserTab,'first',browserTab.shadow.querySelector('.dock').dataset.mode);
  assert.equal(browserTab.shadow.querySelector('.dock').dataset.mode, 'agent');
  assert.equal(browserTab.shadow.querySelector('button').textContent, '人工接管');
  const ref = field(await tabs.execute('first','snapshot'));
  await tabs.execute('first','fill',{ ref,text:'Returned after challenge' });
  assert.equal(browserTab.dom.window.document.querySelector('input').value, 'Returned after challenge');
});

test('challenge handoff does not report success when a critical control step fails', async context => {
  for (const failure of ['detach','control']) await context.test(failure, { timeout:1500 }, async context => {
    const { tabs,host,browserTab } = await fixture(context, { timeouts:{ handoff:80 } });
    const challenge = browserTab.dom.window.document.createElement('div');
    challenge.className = 'captcha-panel';
    browserTab.dom.window.document.body.append(challenge);
    const detach = host.chrome.debugger.detach, send = host.chrome.tabs.sendMessage;
    if (failure === 'detach') host.chrome.debugger.detach = async () => { throw new Error('Detach failed'); };
    else host.chrome.tabs.sendMessage = async (id,message,options) => {
      if (message.action === 'control' && message.args.mode === 'human') return new Promise(() => {});
      return send(id,message,options);
    };
    try {
      await assert.rejects(tabs.execute('first','snapshot'), error =>
        error.code === 'CHALLENGE' && /could not be confirmed/.test(error.message) &&
        !/has been handed off/.test(error.message));
      assert.deepEqual(await tabs.inventory(), [{ id:'first',mode:'human' }]);
      const inputs = host.inputs.length;
      await assert.rejects(tabs.execute('first','press',{ key:'Escape' }),
        error => error.code === 'HUMAN_CONTROL');
      assert.equal(host.inputs.length, inputs);
    } finally {
      host.chrome.debugger.detach = detach;
      host.chrome.tabs.sendMessage = send;
    }
  });
});

test('challenge handoff stays bounded when the group indicator stalls', { timeout:1500 }, async context => {
  const held = Promise.withResolvers();
  context.after(held.resolve);
  const { tabs,host,browserTab } = await fixture(context, { timeouts:{ handoff:80 } });
  const challenge = browserTab.dom.window.document.createElement('div');
  challenge.className = 'captcha-panel';
  browserTab.dom.window.document.body.append(challenge);
  const get = host.chrome.tabGroups.get;
  host.chrome.tabGroups.get = async (...args) => { await held.promise; return get(...args); };
  try {
    await assert.rejects(tabs.execute('first','snapshot'), error =>
      error.code === 'CHALLENGE' && /could not be confirmed/.test(error.message));
    assert.equal(host.attached.has(browserTab.id), false);
    assert.equal(browserTab.shadow.querySelector('.dock').dataset.mode, 'human');
  } finally {
    held.resolve();
    host.chrome.tabGroups.get = get;
  }
});

test('adding tabs preserves the group collapse state', async context => {
  const { tabs,host } = await fixture(context);
  const opened = await tabs.execute('second','open',{ url:'https://fixture.test/second', group:'round-a', title:'轮次', window:1 });
  const group = opened.groupId;
  const collapsed = async () => (await host.chrome.tabGroups.get(group)).collapsed;
  assert.equal(await collapsed(), true);
  await host.chrome.tabGroups.update(group,{ collapsed:false });
  await tabs.execute('third','open',{ url:'https://fixture.test/third', group:'round-a', title:'轮次', window:1 });
  assert.equal(await collapsed(), false);
  await host.chrome.tabGroups.update(group,{ collapsed:true });
  await tabs.execute('fourth','open',{ url:'https://fixture.test/fourth', group:'round-a', title:'轮次', window:1 });
  assert.equal(await collapsed(), true);
});

test('open rides out a tab-strip drag instead of failing', async context => {
  const { tabs,host } = await fixture(context);
  const create = host.chrome.tabs.create;
  let failures = 0;
  host.chrome.tabs.create = async options => {
    if (failures++ < 2) throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    return create(options);
  };
  const opened = await tabs.execute('second','open',{ url:'https://fixture.test/drag' });
  assert.equal(failures, 3);
  assert.ok(opened.groupId >= 0);
  // Other create failures are not drag locks and must still surface immediately.
  host.chrome.tabs.create = async () => { throw new Error('No such window'); };
  await assert.rejects(tabs.execute('third','open',{ url:'https://fixture.test/third' }),/No such window/);
});

test('a new tab can carry a referrer and keep-live from its opener', async context => {
  const { tabs,host } = await fixture(context);
  const opened = await tabs.execute('second','open',{
    url:'https://fixture.test/child', group:'round-a', title:'子页面',
    referrer:'https://fixture.test/', keepLive:true, window:1
  });
  assert.equal(opened.keepLive, true);
  const navigate = host.commands.find(call => call.method === 'Page.navigate');
  assert.equal(navigate.args.url, 'https://fixture.test/child');
  assert.equal(navigate.args.referrer, 'https://fixture.test/');
  assert.ok(host.commands.some(call =>
    call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled === true));
  assert.ok([...host.tabs.values()].some(tab => tab.url === 'https://fixture.test/child'));
  assert.equal((await tabs.execute('second','close')).mode, 'closed');
});

test('human control takes effect at the action boundary and resuming invalidates old refs', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = field(await tabs.execute('first','snapshot'));
  const held = browserTab.cdp.pauseAction('fill');
  context.after(held.release);
  const filling = tabs.execute('first','fill',{ ref,text:'Before handoff' });
  await held.entered;
  const taking = tabs.execute('first','handoff');
  assert.deepEqual(await tabs.inventory(),[{ id:'first',mode:'agent' }]);
  held.release();
  await filling;
  assert.deepEqual(await taking,{ mode:'human',tabId:browserTab.id });
  assert.equal(browserTab.dom.window.document.querySelector('input').value,'Before handoff');
  assert.equal(host.attached.size,0);
  assert.deepEqual(host.focus,[]);
  await assert.rejects(tabs.execute('first','fill',{ ref,text:'After handoff' }),/Human has control/);
  await switchMode(tabs,host,browserTab,'first','human');
  await assert.rejects(tabs.execute('first','fill',{ ref,text:'Old control period' }),/Stale/);
  const fresh = field(await tabs.execute('first','snapshot'));
  assert.notEqual(fresh,ref);
  await tabs.execute('first','fill',{ ref:fresh,text:'New control period' });
  assert.equal(browserTab.dom.window.document.querySelector('input').value,'New control period');
});

test('disconnect drains the in-flight action and refuses writes still waiting in the queue', async context => {
  const { tabs,browserTab,connection,host } = await fixture(context);
  const ref = field(await tabs.execute('first','snapshot'));
  const held = browserTab.cdp.pauseAction('fill');
  context.after(held.release);
  const filling = tabs.execute('first','fill',{ ref,text:'Already executing' });
  await held.entered;
  const rejected = assert.rejects(tabs.execute('first','fill',{ ref,text:'Queued write' }),/offline/);
  connection.online = false;
  const disconnecting = tabs.handoffAll();
  held.release();
  await Promise.all([filling,rejected,disconnecting]);
  assert.equal(browserTab.dom.window.document.querySelector('input').value,'Already executing');
  assert.deepEqual(await tabs.inventory(),[{ id:'first',mode:'human' }]);
  assert.equal(host.attached.size,0);
  await assert.rejects(switchMode(tabs,host,browserTab,'first','human'),/offline/);
});

test('an external debugger detach keeps the session with the agent', async context => {
  const { tabs,browserTab,host,events } = await fixture(context);
  const old = field(await tabs.execute('first','snapshot'));
  const held = browserTab.cdp.pauseAction('fill');
  const filling = tabs.execute('first','fill',{ ref:old,text:'In flight' });
  await held.entered;
  await host.chrome.debugger.detach({ tabId:browserTab.id });
  held.release();
  // Losing the debugger is not the person taking the tab: the action still lands, the session
  // stays with the agent, and the detach is reported instead of silently changing hands.
  assert.equal((await filling).ok, true);
  await until(() => events.some(event => event.debugger?.detached === 'canceled_by_user'));
  assert.equal(events.some(event => event.mode === 'human'), false);
  assert.deepEqual(await tabs.inventory(),[{ id:'first',mode:'agent' }]);
  assert.equal(host.attached.size,0);
  // The next action that needs the debugger re-attaches by itself.
  assert.ok((await tabs.execute('first','screenshot',{ format:'png' })).data);
  assert.equal(host.attached.size,1);
});

test('an action that loses the debugger mid-flight reports the reason and keeps the session', async context => {
  const { tabs,browserTab,host,events } = await fixture(context);
  const old = field(await tabs.execute('first','snapshot'));
  const send = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    if (method === 'Page.captureScreenshot') {
      host.chrome.debugger.sendCommand = send;
      await host.chrome.debugger.detach({ tabId:target.tabId });
      throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}`);
    }
    return send(target, method, args);
  };
  await assert.rejects(tabs.execute('first','screenshot',{ format:'png' }), error => {
    assert.equal(error.code, 'DEBUGGER_DETACHED');
    assert.equal(error.details?.reason, 'canceled_by_user');
    return true;
  });
  assert.equal(events.some(event => event.mode === 'human'), false);
  assert.deepEqual(await tabs.inventory(),[{ id:'first',mode:'agent' }]);
  // The retry re-attaches; refs minted before the detach belong to the page the old attachment
  // was driving, so they are stale rather than silently reused.
  await assert.rejects(tabs.execute('first','fill',{ ref:old,text:'Old' }),/Stale/);
  assert.equal(host.attached.size,1);
  assert.ok((await tabs.execute('first','screenshot',{ format:'png' })).data);
});

test('a human-held tab can still be closed', async context => {
  const { tabs,host } = await fixture(context);
  await tabs.execute('first','handoff');
  assert.deepEqual(await tabs.inventory(),[{ id:'first',mode:'human' }]);
  assert.deepEqual(await tabs.execute('first','close'),{ mode:'closed' });
  assert.deepEqual(await tabs.inventory(),[]);
  assert.equal(host.attached.size,0);
});

test('temporary external redirects preserve agent control and recover on returning to the session origin', async context => {
  const { tabs,host,browserTab,events } = await fixture(context);
  const original = await tabs.execute('first','snapshot');
  await host.chrome.tabs.update(browserTab.id,{ url:'https://other.test/redirect' });
  // The update event and the next command use the same per-session queue.
  for (let attempt = 0; attempt < 3; attempt++)
    await assert.rejects(tabs.execute('first','snapshot'), error => {
      assert.equal(error.code, 'ORIGIN_MISMATCH', `unexpected control error: ${error.message}`);
      return true;
    });
  assert.equal(host.attached.size,0);
  assert.equal(events.some(event => event.mode === 'human'), false);
  await host.chrome.tabs.update(browserTab.id,{ url:'https://fixture.test/return' });
  const returned = await tabs.execute('first','snapshot');
  assert.notEqual(returned.document,original.document);
  await assert.rejects(tabs.execute('first','fill',{ ref:field(original),text:'Old document' }),/Stale/);
  await tabs.execute('first','fill',{ ref:field(returned),text:'Returned' });
  assert.equal(browserTab.dom.window.document.querySelector('input').value,'Returned');
});

test('a redirected agent tab can still be closed without claiming the user took over', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  await tabs.execute('first','snapshot');
  await host.chrome.tabs.update(browserTab.id,{ url:'https://other.test/redirect' });
  assert.deepEqual(await tabs.execute('first','close'),{ mode:'closed' });
  assert.deepEqual(await tabs.inventory(),[]);
  assert.equal(host.tabs.has(browserTab.id),false);
});

test('an explicit handoff during an external redirect still requires the user to return control', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  await tabs.execute('first','snapshot');
  await host.chrome.tabs.update(browserTab.id,{ url:'https://other.test/redirect' });
  await tabs.execute('first','handoff');
  await host.chrome.tabs.update(browserTab.id,{ url:'https://fixture.test/return' });
  await assert.rejects(tabs.execute('first','snapshot'), error => error.code === 'HUMAN_CONTROL');
  assert.equal(host.attached.size,0);
  await switchMode(tabs,host,browserTab,'first','human');
  assert.ok((await tabs.execute('first','snapshot')).nodes.length);
});

test('navigation, external redirects and forged page switches go through the same tab rules', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const original = await tabs.execute('first','snapshot');
  const sender = { id:host.chrome.runtime.id,tab:browserTab,url:'https://fixture.test',frameId:0 };
  for (const bad of [{ ...sender,frameId:1 },{ ...sender,url:'https://other.test' },{ ...sender,id:'another-extension' }])
    await assert.rejects(tabs.switchControl({ type:'switch',session:'first',expected:'agent' },bad),/Not a managed tab/);
  await assert.rejects(tabs.execute('first','navigate',{ url:'https://other.test' }),/Origin mismatch/);
  await tabs.execute('first','navigate',{ url:'https://fixture.test/next' });
  await assert.rejects(tabs.execute('first','fill',{ ref:field(original),text:'Stale navigation' }),/Stale/);
  assert.notEqual((await tabs.execute('first','snapshot')).document,original.document);
  await host.chrome.tabs.update(browserTab.id,{ url:'https://other.test/callback' });
  await assert.rejects(tabs.execute('first','snapshot'), error => error.code === 'ORIGIN_MISMATCH');
  // A page that left the session origin cannot use the in-page switch to resume.
  await assert.rejects(switchMode(tabs,host,browserTab,'first','agent'),/Not a managed tab/);
  await host.chrome.tabs.update(browserTab.id,{ url:'https://fixture.test/return' });
  assert.ok((await tabs.execute('first','snapshot')).nodes.length);
  assert.deepEqual(await tabs.inventory(),[{ id:'first',mode:'agent' }]);
});

test('failed observations restore page controls and permission loss revokes this tab', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const send = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target,method,args) => {
    if (method === 'Accessibility.getFullAXTree') throw new Error('AX failed');
    return send(target,method,args);
  };
  await assert.rejects(tabs.execute('first','snapshot'),/AX failed/);
  assert.equal(browserTab.dom.window.document.documentElement.lastElementChild.style.visibility,'');
  host.chrome.debugger.sendCommand = send;
  assert.ok((await tabs.execute('first','snapshot')).nodes.length);
  host.chrome.permissions.contains = async () => false;
  host.chrome.permissions.onRemoved.fire();
  await until(async () => (await tabs.inventory())[0].mode === 'human');
  assert.equal(host.attached.size,0);
  await assert.rejects(tabs.execute('first','snapshot'),/Human has control/);
});

test('a page switch queued behind close cannot publish control for the closed session', async context => {
  const { tabs,host,browserTab,events } = await fixture(context);
  const remove = host.chrome.tabs.remove;
  let release, announce;
  const entered = new Promise(resolve => { announce = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  host.chrome.tabs.remove = async id => { announce(); await held; return remove(id); };
  const closing = tabs.execute('first','close');
  try {
    await entered;
    const rejected = assert.rejects(tabs.switchControl({ type:'switch',session:'first',expected:'agent' },{
      id:host.chrome.runtime.id,tab:browserTab,url:'https://fixture.test',frameId:0
    }),/Not a managed tab/);
    release();
    await Promise.all([closing,rejected]);
    assert.deepEqual(await tabs.inventory(),[]);
    assert.ok(!events.some(event => event.session === 'first' && event.mode === 'human'));
  } finally { release(); host.chrome.tabs.remove = remove; await closing.catch(() => {}); }
});

test('navigation history, reload and keep-live stay background-safe', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const original = await tabs.execute('first','snapshot');
  await tabs.execute('first','navigate',{ url:'https://fixture.test/next' });
  assert.equal(browserTab.url,'https://fixture.test/next');
  await assert.rejects(tabs.execute('first','fill',{ ref:field(original),text:'stale' }),/Stale/);
  assert.deepEqual(await tabs.execute('first','keep_live',{ enabled:true }),{ keepLive:true, keepLiveMode:'live' });
  assert.ok(host.emulation.some(call => call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled));
  assert.ok(host.emulation.some(call => call.method === 'Page.setWebLifecycleState' && call.args.state === 'active'));
  assert.equal((await tabs.execute('first','reload')).ok,true);
  assert.equal((await tabs.execute('first','back')).url,'https://fixture.test/');
  assert.deepEqual(await tabs.execute('first','keep_live',{ enabled:false }),{ keepLive:false, keepLiveMode:'throttled' });
  assert.ok(host.emulation.some(call => call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled === false));
  assert.deepEqual(host.focus,[]);
});

test('input, locator, inspection and wait actions route through the native page seam', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const originalAct = NativePage.prototype.act, originalGet = NativePage.prototype.get;
  const originalRead = NativePage.prototype.read, originalIs = NativePage.prototype.is;
  const actions = [];
  NativePage.prototype.act = async function(identity, action, args) { actions.push({ action,args }); return { ok:true }; };
  NativePage.prototype.get = async function(identity, args) {
    return args.kind === 'box' ? { ref:args.ref, kind:'box', value:{ x:10, y:20, width:30, height:40 } } : { kind:args.kind, value:'Read' };
  };
  NativePage.prototype.read = async function() {
    return { title:'Fixture', url:browserTab.url, text:'Research desk Read', readyState:'complete' };
  };
  NativePage.prototype.is = async function(identity, args) { return { value:args.state === 'attached' || args.state === 'visible' }; };
  context.after(() => {
    NativePage.prototype.act = originalAct; NativePage.prototype.get = originalGet;
    NativePage.prototype.read = originalRead; NativePage.prototype.is = originalIs;
  });
  const snapshot = await tabs.execute('first','snapshot');
  const button = snapshot.nodes.find(node => node.role === 'button').ref, input = field(snapshot);
  for (const [action,args] of [
    ['dblclick',{ ref:button }], ['type',{ ref:input,text:' more' }], ['hover',{ ref:button }],
    ['focus',{ ref:input }], ['check',{ ref:button }], ['uncheck',{ ref:button }],
    ['scrollintoview',{ ref:button }], ['drag',{ source:button,target:button }], ['select',{ ref:button,value:['a','b'] }]
  ]) await tabs.execute('first',action,args);
  assert.deepEqual(actions.map(item => item.action),['dblclick','type','hover','focus','check','uncheck','scrollintoview','drag','select']);
  await tabs.execute('first','press',{ key:'Control+a' });
  await tabs.execute('first','keyboard',{ mode:'inserttext',text:'typed' });
  await tabs.execute('first','mouse',{ action:'move',x:20,y:30 });
  await tabs.execute('first','mouse',{ action:'wheel',x:20,y:30,dx:2,dy:4 });
  assert.ok(host.inputs.some(call => call.method === 'Input.dispatchKeyEvent' && call.args.modifiers === 2));
  assert.ok(host.inputs.some(call => call.method === 'Input.insertText' && call.args.text === 'typed'));
  assert.ok(host.inputs.some(call => call.method === 'Input.dispatchMouseEvent' && call.args.type === 'mouseWheel'));
  const pageScrolls = [];
  browserTab.dom.window.scrollBy = options => pageScrolls.push(options);
  const scrolled = await tabs.execute('first','scroll',{ dy:900 });
  assert.equal(scrolled.ok, true);
  assert.equal(scrolled.target, 'window');
  assert.deepEqual(JSON.parse(JSON.stringify(pageScrolls[0])), { left:0, top:900, behavior:'instant' }, 'ordinary scrolls stay in the page');
  const humanized = await tabs.execute('first','scroll',{ dy:900, humanize:true });
  assert.equal(humanized.steps,3);
  assert.ok(host.inputs.filter(call => call.args?.type === 'mouseWheel').length >= 4);
  assert.deepEqual(await tabs.execute('first','get',{ kind:'text',ref:button }),{ kind:'text',value:'Read' });
  assert.equal((await tabs.execute('first','read')).text,'Research desk Read');
  assert.deepEqual(await tabs.execute('first','is',{ state:'visible',ref:button }),{ value:true });
  assert.equal((await tabs.execute('first','wait',{ condition:'ref',value:button,state:'visible',timeout:500 })).ok,true);
  assert.equal((await tabs.execute('first','wait',{ condition:'text',value:'Read',timeout:500 })).ok,true);
  assert.equal((await tabs.execute('first','find',{ by:'role',value:'button',name:'Read',action:'click' })).ok,true);
});

test('dialog: open dialogs skip wake CDP for status/accept/dismiss; other actions still wake', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const sendCommand = host.chrome.debugger.sendCommand;
  const wakeCalls = [];
  let blockWake = true;
  host.chrome.debugger.sendCommand = async (...params) => {
    const [, method] = params;
    if (method === 'Page.setWebLifecycleState' || method === 'Emulation.setFocusEmulationEnabled') {
      wakeCalls.push(method);
      if (blockWake) return new Promise(() => {});
    }
    return sendCommand(...params);
  };
  context.after(() => { host.chrome.debugger.sendCommand = sendCommand; });
  const openDialog = () => host.chrome.debugger.onEvent.fire(
    { tabId:browserTab.id }, 'Page.javascriptDialogOpening', { type:'confirm', message:'Continue?' });
  // A renderer blocked on a dialog cannot answer wake CDP; all three dialog sub-actions
  // must return at once instead of running out their deadline.
  openDialog();
  const started = Date.now();
  assert.equal((await tabs.execute('first','dialog',{ action:'status' })).dialog.message, 'Continue?');
  assert.equal((await tabs.execute('first','dialog',{ action:'accept' })).accepted, true);
  openDialog();
  assert.equal((await tabs.execute('first','dialog',{ action:'dismiss' })).accepted, false);
  assert.ok(Date.now() - started < 500, `dialog actions took ${Date.now() - started}ms`);
  assert.deepEqual(wakeCalls, [], 'dialog actions must not issue wake CDP while a dialog is open');
  // Every other page-touching action keeps waking the tab as before.
  blockWake = false;
  const before = wakeCalls.length;
  assert.equal(typeof (await tabs.execute('first','read')).text, 'string');
  assert.ok(wakeCalls.length > before, 'non-dialog actions still issue wake CDP');
});

test('capture, PDF, emulation, dialogs and diagnostics use bounded browser APIs', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const originalGet = NativePage.prototype.get;
  NativePage.prototype.get = async function(identity, args) {
    return args.kind === 'box' ? { ref:args.ref, kind:'box', value:{ x:10, y:20, width:30, height:40 } } : { kind:args.kind, value:null };
  };
  context.after(() => { NativePage.prototype.get = originalGet; });
  const sent = [], send = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (...args) => { sent.push(args[1]); return send(...args); };
  context.after(() => { host.chrome.tabs.sendMessage = send; });
  const shot = await tabs.execute('first','screenshot',{ full:true,format:'png',quality:80,annotated:true });
  assert.equal(shot.format,'png');
  assert.equal(shot.full,true);
  assert.ok(sent.some(message => message.action === 'annotations-start'));
  assert.ok(sent.some(message => message.action === 'annotations-end'));
  const capture = host.commands.find(call => call.method === 'Page.captureScreenshot');
  assert.equal(capture.args.format,'png');
  assert.equal(capture.args.captureBeyondViewport,true);
  assert.deepEqual(capture.args.clip,{ x:0,y:0,width:1024,height:2048,scale:1 });
  assert.equal((await tabs.execute('first','pdf')).format,'pdf');
  assert.equal(host.pdfs.length,1);
  await tabs.execute('first','set',{ setting:'viewport',value:'800 600',scale:2 });
  await tabs.execute('first','set',{ setting:'media',value:'dark reduced-motion' });
  await tabs.execute('first','set',{ setting:'offline',value:'on' });
  await tabs.execute('first','set',{ setting:'headers',value:{ 'X-Test':'yes' } });
  await tabs.execute('first','set',{ setting:'geo',value:'12.3 45.6' });
  await tabs.execute('first','set',{ setting:'device',value:'iPhone 14' });
  await tabs.execute('first','set',{ setting:'credentials',username:'user',password:'pass' });
  for (const method of ['Emulation.setDeviceMetricsOverride','Emulation.setEmulatedMedia','Network.emulateNetworkConditions',
    'Network.setExtraHTTPHeaders','Emulation.setGeolocationOverride','Network.setUserAgentOverride','Emulation.setTouchEmulationEnabled'])
    assert.ok(host.emulation.some(call => call.method === method),method);
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },'Page.javascriptDialogOpening',{ type:'confirm',message:'Continue?' });
  assert.equal((await tabs.execute('first','dialog',{ action:'status' })).dialog.message,'Continue?');
  assert.equal((await tabs.execute('first','dialog',{ action:'accept' })).accepted,true);
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },'Runtime.consoleAPICalled',{ type:'log',args:[{ value:'hello' }] });
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },'Runtime.exceptionThrown',{ exceptionDetails:{ text:'boom',url:browserTab.url,lineNumber:1,columnNumber:2 } });
  assert.equal((await tabs.execute('first','console')).console[0].args[0],'hello');
  assert.equal((await tabs.execute('first','errors')).errors[0].text,'boom');
  const clearedConsole = await tabs.execute('first','console',{ clear:true });
  assert.equal(clearedConsole.console.length,1);
  assert.equal(clearedConsole.console[0].type,'log');
  assert.equal((await tabs.execute('first','errors',{ clear:true })).errors.length,1);
  assert.deepEqual(await tabs.execute('first','console'),{ console:[] });
  assert.deepEqual(await tabs.execute('first','errors'),{ errors:[] });
  const idle = tabs.execute('first','wait',{ condition:'load',value:'networkidle',timeout:1500 });
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },'Network.requestWillBeSent',{ requestId:'request-1' });
  await new Promise(resolve => setTimeout(resolve,50));
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },'Network.loadingFinished',{ requestId:'request-1' });
  assert.equal((await idle).state,'networkidle');
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },'Page.javascriptDialogOpening',{ type:'alert',message:'Notice' });
  await until(() => host.commands.some(call =>
    call.method === 'Page.handleJavaScriptDialog' && call.args.accept === true));
});

test('a hung Chrome command times out without wedging later actions', async context => {
  const { tabs,host } = await fixture(context, { timeouts:{ normal:120, heavy:120, wait:120 } });
  const send = host.chrome.debugger.sendCommand;
  let stuck = true;
  host.chrome.debugger.sendCommand = async (target,method,args) => {
    if (stuck && method === 'Input.dispatchKeyEvent') return new Promise(() => {});
    return send(target,method,args);
  };
  try {
    await assert.rejects(tabs.execute('first','press',{ key:'Tab' }),/timed out inside the extension/);
  } finally {
    stuck = false;
    host.chrome.debugger.sendCommand = send;
  }
  assert.equal((await tabs.execute('first','press',{ key:'Tab' })).ok,true);
  assert.ok((await tabs.execute('first','snapshot')).nodes.length);
});

test('a timed-out command cannot send late input or clean up a later input window', async context => {
  const { tabs,host } = await fixture(context, { timeouts:{ normal:120, heavy:1000 } });
  const send = host.chrome.debugger.sendCommand, sendMessage = host.chrome.tabs.sendMessage;
  const trace = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  context.after(release);
  host.chrome.debugger.sendCommand = async (target,method,args) => {
    if (method === 'Input.dispatchKeyEvent') {
      trace.push(`${args.key}:${args.type}`);
      if (args.key === 'Tab' && args.type === 'keyDown') await held;
    }
    return send(target,method,args);
  };
  host.chrome.tabs.sendMessage = async (id,message,options) => {
    if (message.action === 'input-end') trace.push('input-end');
    return sendMessage(id,message,options);
  };
  await assert.rejects(tabs.execute('first','press',{ key:'Tab' }), error => error.code === 'COMMAND_TIMEOUT');
  await tabs.execute('first','press',{ key:'Enter' });
  trace.push('next-completed');
  release();
  await new Promise(resolve => setTimeout(resolve,20));
  assert.deepEqual(trace.slice(trace.indexOf('next-completed') + 1), [],
    'the expired execution must settle before the next command owns the tab');
  assert.equal(trace.includes('Tab:keyUp'), false);
  assert.equal(trace.filter(item => item === 'input-end').length, 2);
});

test('an open that completes after its deadline does not orphan an unmanaged tab', async context => {
  const { tabs,host } = await fixture(context, { timeouts:{ heavy:120 } });
  const create = host.chrome.tabs.create;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  context.after(release);
  host.chrome.tabs.create = async args => {
    const tab = await create(args);
    await held;
    return tab;
  };
  await assert.rejects(tabs.execute('late','open',{ url:'https://fixture.test/late' }),
    error => error.code === 'COMMAND_TIMEOUT');
  release();
  await until(() => host.tabs.size === 1);
  assert.deepEqual(await tabs.inventory(), [{ id:'first',mode:'agent' }]);
});

test('a debugger attachment acknowledged after timeout is released before reattachment', async context => {
  const { tabs,host } = await fixture(context, { timeouts:{ heavy:120 } });
  const attach = host.chrome.debugger.attach;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  context.after(release);
  host.chrome.debugger.attach = async (...args) => {
    await attach(...args);
    await held;
  };
  await assert.rejects(tabs.execute('first','snapshot'), error => error.code === 'COMMAND_TIMEOUT');
  release();
  await until(() => host.attached.size === 0);
  host.chrome.debugger.attach = attach;
  assert.ok((await tabs.execute('first','snapshot')).nodes.length);
});

test('wait preserves challenge errors instead of retrying them as a timeout', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const challenge = browserTab.dom.window.document.createElement('div');
  challenge.className = 'captcha-panel';
  challenge.textContent = 'verify';
  browserTab.dom.window.document.body.append(challenge);
  for (const args of [
    { condition:'text',value:'Never',timeout:100 },
    { condition:'url',value:'*/done',timeout:100 },
    { condition:'load',timeout:100 }
  ]) {
    await assert.rejects(tabs.execute('first','wait',args), error => error.code === 'CHALLENGE');
    // Each detection yields the tab, so hand it back before observing the next condition.
    await switchMode(tabs,host,browserTab,'first','human');
  }
});

test('wait observes element states, changing text, URL and readiness through the tab interface', async context => {
  const { tabs,browserTab } = await fixture(context);
  const ref = field(await tabs.execute('first','snapshot'));
  const { document } = browserTab.dom.window;
  const input = document.querySelector('input');
  input.disabled = true;
  assert.equal((await tabs.execute('first','wait',{ condition:'ref',value:ref,state:'disabled' })).ok, true);
  input.disabled = false;
  assert.equal((await tabs.execute('first','wait',{ condition:'ref',value:ref,state:'enabled' })).ok, true);
  input.remove();
  assert.equal((await tabs.execute('first','wait',{ condition:'ref',value:ref,state:'detached' })).ok, true);
  setTimeout(() => { document.querySelector('p').textContent = 'Loaded'; }, 10);
  assert.equal((await tabs.execute('first','wait',{ condition:'text',value:'Loaded',timeout:1000 })).ok, true);
  await assert.rejects(tabs.execute('first','wait',{ condition:'text',value:'Never',timeout:100 }),
    error => error.code === 'WAIT_TIMEOUT');
  assert.equal((await tabs.execute('first','wait',{ condition:'url',value:'https://fixture.test/*' })).ok, true);
  let ready = 'loading';
  Object.defineProperty(document,'readyState',{ configurable:true,get:() => ready });
  setTimeout(() => { ready = 'complete'; }, 10);
  assert.equal((await tabs.execute('first','wait',{ condition:'load',timeout:1000 })).ok, true);
});

test('wait URL wildcards match in linear time and stay anchored', async context => {
  const { tabs } = await fixture(context);
  assert.equal((await tabs.execute('first','wait',{ condition:'url',value:'*fixture*' })).ok, true);
  // Anchored like the pattern it replaces: a substring alone is not a match.
  await assert.rejects(tabs.execute('first','wait',{ condition:'url',value:'fixture',timeout:100 }),
    error => error.code === 'WAIT_TIMEOUT');
  // A value of many stars used to become one `.*` per star and blocked the extension for
  // about a minute inside the regex engine before it could time out.
  const started = Date.now();
  await assert.rejects(tabs.execute('first','wait',{ condition:'url',value:`${'*'.repeat(40)}z`,timeout:100 }),
    error => error.code === 'WAIT_TIMEOUT');
  assert.ok(Date.now() - started < 2_000, `wildcard wait took ${Date.now() - started}ms`);
});

test('focused and ref-based typing share IME segments and shifted punctuation', async context => {
  const { tabs,host } = await fixture(context);
  const ref = field(await tabs.execute('first','snapshot'));
  for (const [action,args] of [
    ['type',{ ref,text:'你好:',humanize:true }],
    ['keyboard',{ mode:'type',text:'你好:',humanize:true }]
  ]) {
    host.inputs.length = 0;
    await tabs.execute('first',action,args);
    assert.deepEqual(host.inputs.filter(call => call.method === 'Input.insertText').map(call => call.args.text), ['你好']);
    const punctuation = host.inputs.filter(call =>
      call.method === 'Input.dispatchKeyEvent' && call.args.key === ':');
    assert.deepEqual(punctuation.map(call => [call.args.type,call.args.code,call.args.modifiers]), [
      ['keyDown','Semicolon',8], ['keyUp','Semicolon',8]
    ]);
  }
});

test('background input runs with focus emulation inside an explicit agent input window', async context => {
  const { tabs,host } = await fixture(context);
  const messages = [], sendMessage = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (id,msg,options) => {
    messages.push(msg);
    return sendMessage(id,msg,options);
  };
  const snapshot = await tabs.execute('first','snapshot');
  assert.ok(host.commands.some(call =>
    call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled === true),
    'managed background tabs are treated as focused so native input is acknowledged');
  const button = snapshot.nodes.find(node => node.role === 'button').ref;
  await tabs.execute('first','click',{ ref:button });
  assert.deepEqual(messages.filter(msg => /^input-/.test(msg.action)).map(msg => msg.action),
    ['input-start','input-end'], 'native input gets a window and closes it again');
  await tabs.execute('first','handoff');
  assert.ok(host.commands.some(call =>
    call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled === false),
    'handing control back removes the focus override');
});

test('a stalled wheel falls back to scrolling in the page', async context => {
  const { tabs,host,browserTab } = await fixture(context,
    { timeouts:{ normal:500, heavy:500, wait:500, input:30 } });
  const send = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target,method,args) => {
    if (method === 'Input.dispatchMouseEvent' && args.type === 'mouseWheel') return new Promise(() => {});
    return send(target,method,args);
  };
  context.after(() => { host.chrome.debugger.sendCommand = send; });
  const pageScrolls = [];
  browserTab.dom.window.scrollBy = options => pageScrolls.push(options);
  const scrolled = await tabs.execute('first','scroll',{ dy:400, humanize:true });
  assert.equal(scrolled.ok, true);
  assert.equal(scrolled.target, 'window');
  assert.equal(pageScrolls[0].top, 400);
});

// --- settle after actions (T1) ---

const buttonRef = snapshot => snapshot.nodes.find(node => node.role === 'button').ref;

test('settle: a click that navigates returns the document the next snapshot sees', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () =>
    setTimeout(() => host.chrome.tabs.update(browserTab.id, { url:'https://fixture.test/next' }), 10);
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot) });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.settled, true);
  assert.notEqual(clicked.document, snapshot.document);
  const after = await tabs.execute('first','snapshot');
  assert.equal(after.document, clicked.document);
  assert.equal(after.url, 'https://fixture.test/next');
});

test('settle: a navigation that commits during the click is not reported as a failed action', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    void host.chrome.tabs.update(browserTab.id, { url:'https://fixture.test/fast' });
  };
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot) });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.settled, true);
  assert.equal((await tabs.execute('first','snapshot')).document, clicked.document);
});

test('settle: a request started by the action holds the result until the page is quiet', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Network.requestWillBeSent', { requestId:'action-1' });
    setTimeout(() => host.chrome.debugger.onEvent.fire(
      { tabId:browserTab.id }, 'Network.loadingFinished', { requestId:'action-1' }), 60);
  };
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot) });
  assert.equal(clicked.settled, true);
  assert.equal(clicked.document, snapshot.document);
  assert.ok(Date.now() - started >= 450, `settle returned after ${Date.now() - started}ms`);
});

test('settle: a request that never finishes returns settled:false at the deadline', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Network.requestWillBeSent', { requestId:'long-poll' });
  context.after(() => host.chrome.debugger.onEvent.fire(
    { tabId:browserTab.id }, 'Network.loadingFailed', { requestId:'long-poll' }));
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:150 });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.settled, false);
  assert.equal(clicked.document, snapshot.document);
  // It must have waited out the deadline rather than returning before the network went quiet.
  assert.ok(Date.now() - started >= 120, `settle returned after ${Date.now() - started}ms`);
  assert.ok(Date.now() - started < 1_000, `settle waited ${Date.now() - started}ms`);
});

test('settle: a top-level commit drops requests the previous document left behind', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    setTimeout(() => {
      const fire = (method, params) => host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, method, params);
      fire('Page.frameStartedLoading', { frameId:'root' });
      // A cross-site iframe Document finishes on its own target, so this session never sees its
      // terminal event. It must not survive the commit that tears the iframe down.
      fire('Network.requestWillBeSent', { requestId:'orphan-doc', frameId:'child', loaderId:'old', type:'Document' });
      void host.chrome.tabs.update(browserTab.id, { url:'https://fixture.test/next' });
      fire('Page.frameNavigated', { frame:{ id:'root', loaderId:'nav-2', url:'https://fixture.test/next' } });
      fire('Network.requestWillBeSent', { requestId:'next-doc', frameId:'root', loaderId:'nav-2', type:'Document' });
      setTimeout(() => fire('Network.loadingFinished', { requestId:'next-doc' }), 30);
    }, 0);
  };
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:2_000 });
  assert.equal(clicked.settled, true);
  assert.notEqual(clicked.document, snapshot.document);
  assert.ok(Date.now() - started < 1_500, `settle waited ${Date.now() - started}ms for an orphaned request`);
});

test('settle: a detached frame releases the request that can no longer finish', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    setTimeout(() => {
      host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Network.requestWillBeSent',
        { requestId:'frame-doc', frameId:'child', loaderId:'nav-1', type:'Document' });
      setTimeout(() => host.chrome.debugger.onEvent.fire(
        { tabId:browserTab.id }, 'Page.frameDetached', { frameId:'child' }), 20);
    }, 0);
  };
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:1_200 });
  assert.equal(clicked.settled, true);
  assert.equal(clicked.document, snapshot.document);
});

test('settle: a navigation that started but has not committed is reported as pending', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    setTimeout(() => host.chrome.debugger.onEvent.fire(
      { tabId:browserTab.id }, 'Page.frameStartedLoading', { frameId:'root' }), 0);
  };
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:650 });
  assert.equal(clicked.settled, false);
  assert.equal(clicked.navigationPending, true);
  assert.equal(clicked.document, snapshot.document);
  assert.ok(Date.now() - started >= 600, `settle returned after ${Date.now() - started}ms`);
});

test('settle: a navigation that never commits is not reported as settled', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const update = host.chrome.tabs.update;
  // A drip response keeps the old document on screen; the tab URL update never lands a commit.
  host.chrome.tabs.update = async (id, options) => {
    if (options?.url?.endsWith('/drip')) {
      host.chrome.debugger.onEvent.fire({ tabId:id }, 'Page.frameStartedLoading', { frameId:'root' });
      return browserTab;
    }
    return update(id, options);
  };
  context.after(() => { host.chrome.tabs.update = update; });
  const started = Date.now();
  const result = await tabs.execute('first','navigate',{ url:'https://fixture.test/drip', settleTimeout:650 });
  assert.equal(result.ok, true);
  assert.equal(result.settled, false);
  assert.equal(result.navigationPending, true);
  assert.equal(result.document, snapshot.document);
  assert.ok(Date.now() - started >= 600, `settle returned after ${Date.now() - started}ms`);
});

test('settle: a cancelled navigation releases the pending guard', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    setTimeout(() => {
      host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.frameStartedLoading', { frameId:'root' });
      setTimeout(() => host.chrome.debugger.onEvent.fire(
        { tabId:browserTab.id }, 'Page.frameStoppedLoading', { frameId:'root' }), 20);
    }, 0);
  };
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:1_500 });
  assert.equal(clicked.settled, true);
  assert.equal(clicked.navigationPending, undefined);
});

test('settle: a document that stays loading fails with SETTLE_TIMEOUT and the session survives', async context => {
  const { tabs,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const document = browserTab.dom.window.document;
  Object.defineProperty(document, 'readyState', { configurable:true, get:() => 'loading' });
  await assert.rejects(tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:200 }),
    error => error.code === 'SETTLE_TIMEOUT');
  delete document.readyState;
  assert.equal((await tabs.execute('first','snapshot')).document, snapshot.document);
});

test('settle: a failed poll does not report the document the action left behind', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const send = host.chrome.tabs.sendMessage;
  const navigate = host.chrome.tabs.update;
  let blocks = 0;
  // Fail the reads that land on the document the click navigated to, so the poll that spans the
  // commit throws instead of returning the new token.
  host.chrome.tabs.update = async (...params) => {
    const tab = await navigate(...params);
    blocks = 2;
    return tab;
  };
  host.chrome.tabs.sendMessage = async (...params) => {
    if (blocks > 0 && params[1]?.action === 'state') {
      blocks -= 1;
      throw new Error('The message port closed before a response was received');
    }
    return send(...params);
  };
  context.after(() => { host.chrome.tabs.update = navigate; host.chrome.tabs.sendMessage = send; });
  // The navigation must start inside the grace window; after it the action may legitimately
  // settle against the old document before the navigation begins.
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    setTimeout(() => { void host.chrome.tabs.update(browserTab.id, { url:'https://fixture.test/after' }); }, 120);
  };
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:3_000 });
  assert.equal(clicked.settled, true);
  assert.notEqual(clicked.document, snapshot.document,
    'a failed poll must not fall back to the token of the document the action left');
  assert.equal((await tabs.execute('first','snapshot')).document, clicked.document);
});

test('settle: a poll that keeps failing never reports the action as settled', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const send = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (...params) => {
    if (params[1]?.action === 'state') throw new Error('No response from page');
    return send(...params);
  };
  context.after(() => { host.chrome.tabs.sendMessage = send; });
  await assert.rejects(tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:200 }),
    error => error.code === 'SETTLE_TIMEOUT');
  browserTab.dom.window.document.querySelector('button').onclick = null;
});

test('settle: a page that is only interactive at the deadline fails with SETTLE_TIMEOUT', async context => {
  const { tabs,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const document = browserTab.dom.window.document;
  Object.defineProperty(document, 'readyState', { configurable:true, get:() => 'interactive' });
  await assert.rejects(tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:200 }),
    error => error.code === 'SETTLE_TIMEOUT');
  delete document.readyState;
});

test('settle: a hung poll is bounded by settleTimeout instead of the command budget', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const send = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (...params) => {
    if (params[1]?.action === 'state') return new Promise(() => {});
    return send(...params);
  };
  context.after(() => { host.chrome.tabs.sendMessage = send; });
  const started = Date.now();
  await assert.rejects(tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:200 }),
    error => error.code === 'SETTLE_TIMEOUT');
  assert.ok(Date.now() - started < 1_000, `settle took ${Date.now() - started}ms`);
  browserTab.dom.window.document.querySelector('button').onclick = null;
});

test('settle: waits on page events instead of polling on a fixed cadence', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const send = host.chrome.tabs.sendMessage;
  let polls = 0;
  host.chrome.tabs.sendMessage = async (...params) => {
    if (params[1]?.action === 'state') polls += 1;
    return send(...params);
  };
  context.after(() => { host.chrome.tabs.sendMessage = send; });
  // A request started before the action holds settle open; while it is in flight the loop must
  // wait for the terminal network event instead of re-reading the page every 100ms.
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Network.requestWillBeSent', { requestId:'r1' });
  let done = false;
  const pending = tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:3_000 })
    .then(result => { done = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(done, false);
  assert.ok(polls <= 2, `settle polled ${polls} times while a request was in flight`);
  const finished = Date.now();
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Network.loadingFinished', { requestId:'r1' });
  const clicked = await pending;
  assert.equal(clicked.settled, true);
  assert.equal(clicked.document, snapshot.document);
  // loadingFinished wakes the loop; settle then waits out the 500ms quiet window, not the timeout.
  const elapsed = Date.now() - finished;
  assert.ok(elapsed >= 450 && elapsed < 700, `settle finished ${elapsed}ms after loadingFinished`);
});

test('settle: console output during settle does not hold the page open', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const timer = setInterval(() => host.chrome.debugger.onEvent.fire(
    { tabId:browserTab.id }, 'Runtime.consoleAPICalled', { type:'log', args:[{ value:'tick' }] }), 30);
  context.after(() => clearInterval(timer));
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:3_000 });
  clearInterval(timer);
  assert.equal(clicked.settled, true);
  assert.ok(Date.now() - started < 1_000, `console events delayed settle to ${Date.now() - started}ms`);
});

test('settle: a JavaScript dialog reports the page as unstable instead of hanging', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  browserTab.dom.window.document.querySelector('button').onclick = () => {
    setTimeout(() => host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },
      'Page.javascriptDialogOpening', { type:'confirm', message:'Continue?' }), 20);
  };
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:3_000 });
  assert.equal(clicked.settled, false);
  assert.equal(clicked.dialog, true);
  assert.ok(Date.now() - started < 1_000, `dialog settle took ${Date.now() - started}ms`);
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.javascriptDialogClosed', { result:false });
  browserTab.dom.window.document.querySelector('button').onclick = null;
});

test('settle: a dialog that opens before the action returns reports unstable instead of timing out', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const sendCommand = host.chrome.debugger.sendCommand;
  const sendMessage = host.chrome.tabs.sendMessage;
  let blocked = false;
  host.chrome.debugger.sendCommand = async (...params) => {
    const [, method, args] = params;
    if (blocked && method.startsWith('Runtime.')) return new Promise(() => {});
    if (method === 'Input.dispatchMouseEvent' && args?.type === 'mouseReleased') {
      blocked = true;
      host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },
        'Page.javascriptDialogOpening', { type:'confirm', message:'Continue?' });
      return {};
    }
    return sendCommand(...params);
  };
  host.chrome.tabs.sendMessage = async (...params) => {
    if (blocked && params[1]?.action === 'document') return new Promise(() => {});
    return sendMessage(...params);
  };
  context.after(() => {
    host.chrome.debugger.sendCommand = sendCommand;
    host.chrome.tabs.sendMessage = sendMessage;
  });
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:3_000 });
  assert.equal(clicked.settled, false);
  assert.equal(clicked.dialog, true);
  assert.ok(Date.now() - started < 1_000, `dialog during act took ${Date.now() - started}ms`);
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.javascriptDialogClosed', { result:false });
  browserTab.dom.window.document.querySelector('button').onclick = null;
});

test('settle: a dialog that opens during a poll cuts the poll short', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const send = host.chrome.tabs.sendMessage;
  let hang = true;
  host.chrome.tabs.sendMessage = async (...params) => {
    if (hang && params[1]?.action === 'state') return new Promise(() => {});
    return send(...params);
  };
  context.after(() => { host.chrome.tabs.sendMessage = send; });
  setTimeout(() => host.chrome.debugger.onEvent.fire({ tabId:browserTab.id },
    'Page.javascriptDialogOpening', { type:'confirm', message:'Continue?' }), 40);
  const started = Date.now();
  const clicked = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settleTimeout:3_000 });
  assert.equal(clicked.settled, false);
  assert.equal(clicked.dialog, true);
  assert.ok(Date.now() - started < 1_000, `dialog settle took ${Date.now() - started}ms`);
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.javascriptDialogClosed', { result:false });
  hang = false;
});

test('settle: settle:false returns as soon as the input is sent; navigate settles by default', async context => {
  const { tabs } = await fixture(context);
  const snapshot = await tabs.execute('first','snapshot');
  const started = Date.now();
  const plain = await tabs.execute('first','click',{ ref:buttonRef(snapshot), settle:false });
  assert.equal(plain.ok, true);
  assert.equal(plain.settled, undefined);
  assert.ok(Date.now() - started < 250, `settle:false took ${Date.now() - started}ms`);
  const navigated = await tabs.execute('first','navigate',{ url:'https://fixture.test/second' });
  assert.equal(navigated.settled, true);
  assert.equal((await tabs.execute('first','snapshot')).document, navigated.document);
});

test('a failure before dispatch is marked retryable; a page failure is not', async context => {
  const { tabs } = await fixture(context);
  // Rejected before a tab is created: nothing reached Chrome, so the host may retry.
  await assert.rejects(tabs.execute('first','open',{ url:'chrome://settings' }), error => {
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.equal(error.dispatched, false);
    return true;
  });
  // The page did receive the click; a stale ref is a failure after dispatch.
  await assert.rejects(tabs.execute('first','click',{ ref:'missing-ref' }), error => {
    assert.equal(error.code, 'STALE_REF');
    assert.equal(error.dispatched, true);
    return true;
  });
});

async function downloadRef(tabs, browserTab, { href = '/files/report.pdf', text = 'report', download = null, session = 'first' } = {}) {
  const anchor = browserTab.dom.window.document.createElement('a');
  anchor.href = href;
  anchor.textContent = text;
  if (download !== null) anchor.setAttribute('download', download);
  browserTab.dom.window.document.querySelector('main').append(anchor);
  const snapshot = await tabs.execute(session,'snapshot');
  return snapshot.nodes.find(node => node.role === 'link' && node.name === text).ref;
}
// Clicks a link the way an agent would, without settling: the cause window is what the test is
// about, so the action must return immediately after the click.
async function clickDownload(tabs, browserTab, { href = '/files/report.pdf', text = 'report', session = 'first' } = {}) {
  const ref = await downloadRef(tabs, browserTab, { href, text, session });
  const anchor = [...browserTab.dom.window.document.querySelectorAll('a')]
    .find(node => node.textContent === text);
  anchor.addEventListener('click', event => event.preventDefault());
  await tabs.execute(session,'click',{ ref, settle:false });
}
const downloadCallsFor = (host, id) => host.downloads.calls.filter(call => call.args === id || call.args?.id === id);
// A link only becomes evidence when the snapshot asks for hrefs, which is how an agent sees a
// cross-origin download target it can never click (clicking one requires human control).
async function linkedRef(tabs, browserTab, { href, text, session = 'first' }) {
  const anchor = browserTab.dom.window.document.createElement('a');
  anchor.href = href;
  anchor.textContent = text;
  browserTab.dom.window.document.querySelector('main').append(anchor);
  const snapshot = await tabs.execute(session,'snapshot',{ include:['href'] });
  const node = snapshot.nodes.find(item => item.role === 'link' && item.name === text);
  return { ref:node?.ref, href:node?.href };
}

test('download: an explicit link starts one owned download and status reports progress', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = await downloadRef(tabs,browserTab);
  host.downloads.queue({ filename:'/tmp/Downloads/report.pdf', mime:'application/pdf',
    state:'in_progress', totalBytes:100, bytesReceived:40, paused:true });
  const started = await tabs.execute('first','download',{ ref, name:'report.pdf' });
  assert.deepEqual(Object.keys(started), ['downloadId']);
  assert.equal(host.downloads.items.get(started.downloadId).byExtensionId, host.chrome.runtime.id);
  assert.deepEqual(host.downloads.calls.find(call => call.method === 'download').args,
    { url:'https://fixture.test/files/report.pdf', filename:'report.pdf', conflictAction:'uniquify', saveAs:false });
  assert.deepEqual(await tabs.execute('first','download_status',{ downloadId:started.downloadId, maxBytes:200 }), {
    state:'in_progress', bytesReceived:40, totalBytes:100, filename:'/tmp/Downloads/report.pdf',
    mime:'application/pdf', danger:'safe', paused:true, error:null });
  assert.deepEqual(await tabs.execute('first','download_cancel',{ downloadId:started.downloadId }),
    { downloadId:started.downloadId });
  assert.deepEqual(downloadCallsFor(host,started.downloadId).map(call => call.method),
    ['search','cancel','removeFile','erase']);
  assert.equal(host.downloads.items.has(started.downloadId), false);
  await assert.rejects(tabs.execute('first','download_status',{ downloadId:started.downloadId }),
    error => error.code === 'INVALID_REQUEST');
  // The page-initiated guard must leave the explicit download alone.
  assert.equal(host.downloads.calls.filter(call => call.method === 'cancel').length, 1);
});

test('download: rejects missing, non-http and cross-origin hrefs', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const external = await downloadRef(tabs,browserTab,{ href:'https://other.test/x', text:'external' });
  await assert.rejects(tabs.execute('first','download',{ ref:external }),
    error => error.code === 'ORIGIN_MISMATCH');
  for (const [href,text] of [['javascript:void(0)','js'],['data:text/plain,hi','data'],['file:///etc/passwd','file']]) {
    const ref = await downloadRef(tabs,browserTab,{ href, text });
    await assert.rejects(tabs.execute('first','download',{ ref }),
      error => error.code === 'INVALID_REQUEST', `${href} must be rejected`);
  }
  const button = (await tabs.execute('first','snapshot')).nodes.find(node => node.role === 'button').ref;
  await assert.rejects(tabs.execute('first','download',{ ref:button }),
    error => error.code === 'INVALID_REQUEST');
  assert.equal(host.downloads.calls.length, 0);
});

test('download_status: exceeding maxBytes cancels and erases for total or received bytes', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = await downloadRef(tabs,browserTab);
  host.downloads.queue({ totalBytes:2_000, bytesReceived:10 });
  const first = await tabs.execute('first','download',{ ref });
  const status = await tabs.execute('first','download_status',{ downloadId:first.downloadId, maxBytes:1_000 });
  assert.equal(status.state, 'interrupted');
  assert.equal(status.error, 'USER_CANCELED');
  assert.equal(status.totalBytes, 2_000);
  assert.deepEqual(downloadCallsFor(host,first.downloadId).map(call => call.method),
    ['search','cancel','removeFile','erase']);
  assert.equal(host.downloads.items.has(first.downloadId), false);
  // Once the record is gone, status still reports the observed failure so the host can map it.
  assert.equal((await tabs.execute('first','download_status',{ downloadId:first.downloadId })).state, 'interrupted');

  host.downloads.queue({ totalBytes:10_000, bytesReceived:1_001 });
  const second = await tabs.execute('first','download',{ ref });
  const received = await tabs.execute('first','download_status',{ downloadId:second.downloadId, maxBytes:1_000 });
  assert.equal(received.state, 'interrupted');
  assert.equal(received.bytesReceived, 1_001);

  // Cleanup stays idempotent after the guard already erased the record.
  await tabs.execute('first','download_cancel',{ downloadId:first.downloadId });
  await assert.rejects(tabs.execute('first','download_cancel',{ downloadId:first.downloadId }),
    error => error.code === 'INVALID_REQUEST');
});

test('download_status: an interrupted download reports the Chrome error and cancel cleans the record', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = await downloadRef(tabs,browserTab);
  host.downloads.queue({ state:'interrupted', error:'NETWORK_FAILED', bytesReceived:12, totalBytes:100 });
  const { downloadId } = await tabs.execute('first','download',{ ref });
  const status = await tabs.execute('first','download_status',{ downloadId });
  assert.equal(status.state, 'interrupted');
  assert.equal(status.error, 'NETWORK_FAILED');
  assert.equal(status.bytesReceived, 12);
  await tabs.execute('first','download_cancel',{ downloadId });
  assert.equal(host.downloads.items.has(downloadId), false);
  assert.deepEqual(downloadCallsFor(host,downloadId).map(call => call.method),
    ['search','cancel','removeFile','erase']);
});

test('download_release: optionally removes the source file, erases the record and drops ownership', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = await downloadRef(tabs,browserTab);
  host.downloads.queue({ state:'complete', bytesReceived:100, totalBytes:100 });
  const { downloadId } = await tabs.execute('first','download',{ ref });
  assert.deepEqual(await tabs.execute('first','download_release',{ downloadId, removeFile:true }),
    { downloadId });
  assert.equal(host.downloads.items.has(downloadId), false);
  const calls = downloadCallsFor(host,downloadId).map(call => call.method);
  assert.ok(calls.includes('removeFile'));
  assert.ok(calls.includes('erase'));
  await assert.rejects(tabs.execute('first','download_release',{ downloadId, removeFile:true }),
    error => error.code === 'INVALID_REQUEST');
});

test('download_status: another session cannot read or cancel an owned id', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = await downloadRef(tabs,browserTab);
  const { downloadId } = await tabs.execute('first','download',{ ref });
  await tabs.execute('second','open',{ url:'https://fixture.test/second' });
  for (const action of ['download_status','download_cancel','download_release'])
    await assert.rejects(tabs.execute('second',action,{ downloadId, removeFile:true }),
      error => error.code === 'INVALID_REQUEST');
  assert.equal(host.downloads.items.has(downloadId), true);
});

test('download guard: a person clicking inside an agent-origin iframe keeps the file', async context => {
  const { tabs,host,events,browserTab } = await fixture(context);
  // The agent tab has seen the link; under the old rule that alone was enough evidence.
  await linkedRef(tabs,browserTab,{ href:'https://fixture.test/files/report.pdf', text:'report' });
  // A person's page elsewhere embeds the agent's origin in an iframe. The click sends the agent
  // page as the referrer, but nobody acted in the agent tab, so the download is not ours.
  host.chrome.tabs.create({ url:'https://human.test/', active:false });
  const item = host.downloads.create({ url:'https://fixture.test/files/report.pdf', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.deepEqual(downloadCallsFor(host,item.id), []);
  assert.equal(events.some(event => event.download?.action === 'blocked'), false);
  // The blind spot stays visible: the request still names the agent session's origin.
  const audit = events.find(event => event.download);
  assert.equal(audit.download.action, 'unattributed');
  assert.equal(audit.download.reason, 'unmatched_path');
});

test('download guard: an agent click on a same-origin attachment is blocked', async context => {
  const { tabs,host,events,browserTab } = await fixture(context);
  await clickDownload(tabs,browserTab);
  const item = host.downloads.create({ url:'https://fixture.test/files/report.pdf', referrer:'https://fixture.test/' });
  assert.equal('tabId' in item, false);
  await until(() => !host.downloads.items.has(item.id));
  assert.deepEqual(downloadCallsFor(host,item.id).map(call => call.method), ['cancel','removeFile','erase']);
  const blocked = events.find(event => event.download?.action === 'blocked');
  assert.deepEqual(blocked.download, { action:'blocked', origin:'https://fixture.test',
    url:'https://fixture.test/files/report.pdf', reason:'cause' });
  // The guard hands the tab back so later commands get HUMAN_CONTROL instead of continuing.
  assert.equal((await tabs.inventory())[0].mode, 'human');
});

test('download guard: a click on a button explains a script-driven download', async context => {
  const { tabs,host,events } = await fixture(context);
  const button = (await tabs.execute('first','snapshot')).nodes.find(node => node.role === 'button');
  await tabs.execute('first','click',{ ref:button.ref, settle:false });
  const item = host.downloads.create({ url:'https://fixture.test/generated.csv', referrer:'https://fixture.test/' });
  await until(() => !host.downloads.items.has(item.id));
  assert.equal(events.find(event => event.download)?.download.reason, 'cause');
});

test('download guard: an Enter press on the page is a cause', async context => {
  const { tabs,host,events } = await fixture(context);
  await tabs.execute('first','press',{ key:'Enter', settle:false });
  const item = host.downloads.create({ url:'https://fixture.test/submitted.pdf', referrer:'https://fixture.test/' });
  await until(() => !host.downloads.items.has(item.id));
  assert.equal(events.find(event => event.download)?.download.reason, 'cause');
});

test('download guard: a download after the cause window is passed and audited', async context => {
  const { tabs,host,events,browserTab } = await fixture(context,{ downloadCauseMs:25 });
  await clickDownload(tabs,browserTab);
  // Three seconds in the real world, 25ms here: the action is outside the window by the time the
  // download arrives, so the guard must prefer the person's file over an unprovable claim.
  await new Promise(resolve => setTimeout(resolve, 40));
  const item = host.downloads.create({ url:'https://fixture.test/files/report.pdf', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.deepEqual(downloadCallsFor(host,item.id), []);
  const audit = events.find(event => event.download);
  assert.equal(audit.download.action, 'unattributed');
  assert.equal(audit.download.reason, 'unmatched_path');
});

test('download guard: a failed click leaves no cause behind', async context => {
  const { tabs,host,events } = await fixture(context);
  await assert.rejects(tabs.execute('first','click',{ ref:'missing-ref' }), error => error.code === 'STALE_REF');
  const item = host.downloads.create({ url:'https://fixture.test/files/report.pdf', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.deepEqual(downloadCallsFor(host,item.id), []);
  assert.equal(events.some(event => event.download?.action === 'blocked'), false);
});

test('download guard: two agent tabs downloading at once are both cleaned up', async context => {
  const { tabs,host } = await fixture(context);
  await tabs.execute('first','navigate',{ url:'https://fixture.test/first' });
  await clickDownload(tabs,[...host.tabs.values()][0],{ href:'https://fixture.test/a.bin', text:'a' });
  await tabs.execute('second','open',{ url:'https://fixture.test/second' });
  await clickDownload(tabs,[...host.tabs.values()].at(-1),{ href:'https://fixture.test/b.bin', text:'b', session:'second' });
  const first = host.downloads.create({ url:'https://fixture.test/a.bin', referrer:'https://fixture.test/first' });
  const second = host.downloads.create({ url:'https://fixture.test/b.bin', referrer:'https://fixture.test/second' });
  await until(() => !host.downloads.items.has(first.id) && !host.downloads.items.has(second.id));
  for (const item of [first,second])
    assert.deepEqual(downloadCallsFor(host,item.id).map(call => call.method),
      ['cancel','removeFile','erase']);
});

test('download guard: a human tab showing the same page keeps the download and is audited', async context => {
  const { tabs,host,events } = await fixture(context);
  await tabs.execute('second','open',{ url:'https://fixture.test/second' });
  // A person's own tab on the very page the referrer names makes the source unprovable.
  host.chrome.tabs.create({ url:'https://fixture.test/', active:false });
  const item = host.downloads.create({ url:'https://fixture.test/ambiguous.bin', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.equal(downloadCallsFor(host,item.id).length, 0);
  const audit = events.find(event => event.download);
  assert.equal(audit.download.action, 'unattributed');
  assert.equal(audit.download.reason, 'ambiguous_tab');
  assert.equal(audit.download.origin, 'https://fixture.test');
});

test('download guard: an origin-only referrer from an agent page is passed but audited', async context => {
  const { tabs,host,events } = await fixture(context);
  await tabs.execute('first','close');
  await tabs.execute('second','open',{ url:'https://fixture.test/second' });
  // A stripped cross-origin referrer keeps the origin but not the path, so no tab matches.
  const item = host.downloads.create({ url:'https://fixture.test/file?token=secret', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.equal(downloadCallsFor(host,item.id).length, 0);
  const audit = events.find(event => event.download);
  assert.equal(audit.download.action, 'unattributed');
  assert.equal(audit.download.reason, 'unmatched_path');
  assert.equal(audit.download.url, 'https://fixture.test/file?token=secret');
});

test('download guard: incognito downloads are never matched to a managed tab', async context => {
  const { host } = await fixture(context);
  const item = host.downloads.create({ url:'https://fixture.test/private.bin', referrer:'https://fixture.test/', incognito:true });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.equal(downloadCallsFor(host,item.id).length, 0);
});

test('download guard: a person downloading cross-origin keeps the file', async context => {
  const { tabs,host,events } = await fixture(context);
  // The agent tab sits on the site root; a person's tab is elsewhere on the same site and
  // downloads from another origin, so the browser sends only the site origin as the referrer.
  host.chrome.tabs.create({ url:'https://fixture.test/other', active:false });
  const item = host.downloads.create({ url:'https://downloads-b.test/file.zip', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.deepEqual(downloadCallsFor(host,item.id), []);
  assert.equal(events.some(event => event.download?.action === 'blocked'), false);
});

test('download guard: an agent click cannot claim a file from another site', async context => {
  const { tabs,host,events,browserTab } = await fixture(context);
  await clickDownload(tabs,browserTab);
  // The referrer names the agent page, but the file's origin is elsewhere, which a click on the
  // agent's page cannot explain.
  const item = host.downloads.create({ url:'https://downloads-b.test/file.zip', referrer:'https://fixture.test/' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.deepEqual(downloadCallsFor(host,item.id), []);
  assert.equal(events.some(event => event.download?.action === 'blocked'), false);
  assert.equal(events.find(event => event.download)?.download.reason, 'unmatched_path');
});

test('download guard: a click explains a blob download with no comparable origin', async context => {
  const { tabs,host,events,browserTab } = await fixture(context);
  await clickDownload(tabs,browserTab);
  const item = host.downloads.create({ url:'blob:https://fixture.test/2f0c4e6a', referrer:'https://fixture.test/' });
  await until(() => !host.downloads.items.has(item.id));
  const blocked = events.find(event => event.download?.action === 'blocked');
  assert.deepEqual(blocked.download, { action:'blocked', origin:'https://fixture.test',
    url:'blob:https://fixture.test/2f0c4e6a', reason:'cause' });
});

test('download guard: a person on another page of the same site keeps the file', async context => {
  const { tabs,host,events } = await fixture(context);
  await tabs.execute('first','navigate',{ url:'https://fixture.test/files' });
  host.chrome.tabs.create({ url:'https://fixture.test/other', active:false });
  const item = host.downloads.create({ url:'https://fixture.test/files/report.pdf', referrer:'https://fixture.test/other' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(host.downloads.items.has(item.id), true);
  assert.deepEqual(downloadCallsFor(host,item.id), []);
  assert.equal(events.some(event => event.download?.action === 'blocked'), false);
});

test('download: an extension without the downloads permission reports UNAVAILABLE before dispatch', async context => {
  const { tabs,host,browserTab } = await fixture(context,{ downloads:false });
  const ref = await downloadRef(tabs,browserTab);
  await assert.rejects(tabs.execute('first','download',{ ref }), error => {
    assert.equal(error.code, 'UNAVAILABLE');
    assert.equal(error.dispatched, false);
    assert.match(error.message, /downloads/);
    assert.match(error.message, /reload/i);
    return true;
  });
  assert.deepEqual(host.downloads.calls, []);
});

test('download: download links and file inputs still require human control', async context => {
  const { tabs,browserTab } = await fixture(context);
  const link = await downloadRef(tabs,browserTab,{ href:'/files/a.pdf', text:'saved', download:'a.pdf' });
  await assert.rejects(tabs.execute('first','click',{ ref:link }), error => {
    assert.equal(error.code, 'HUMAN_CONTROL');
    assert.match(error.message, /download/i);
    return true;
  });
  browserTab.dom.window.document.querySelector('label').remove();
  const input = browserTab.dom.window.document.createElement('input');
  input.type = 'file';
  browserTab.dom.window.document.querySelector('main').append(input);
  const snapshot = await tabs.execute('first','snapshot');
  const fileRef = snapshot.nodes.find(node => node.role === 'textbox').ref;
  await assert.rejects(tabs.execute('first','click',{ ref:fileRef }), error => {
    assert.equal(error.code, 'HUMAN_CONTROL');
    assert.match(error.message, /File inputs/);
    return true;
  });
});

test('resume takes a handed-off tab back only on its origin and while human-controlled', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  await assert.rejects(tabs.execute('first','resume',{}), error => {
    assert.equal(error.code,'HUMAN_CONTROL');
    return true;
  });
  const handed = await tabs.execute('first','handoff');
  assert.equal(handed.mode,'human');
  assert.equal(handed.tabId,browserTab.id);
  const resumed = await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  assert.equal(resumed.mode,'agent');
  assert.equal(resumed.tabId,browserTab.id);
  // Nothing about the restored tab is attached twice: a snapshot still works and refs are new.
  const snapshot = await tabs.execute('first','snapshot');
  assert.ok(snapshot.nodes.length > 0);
  await tabs.execute('first','handoff');
  // A person who navigates elsewhere keeps the tab: the origin check must fail before rebinding.
  browserTab.url = 'https://other.test/page';
  await assert.rejects(tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' }), error => {
    assert.equal(error.code,'ORIGIN_MISMATCH');
    return true;
  });
  // The host's origin check cannot save a tab that is gone: the live-tab lookup fails first.
  browserTab.url = 'https://fixture.test/back';
  host.tabs.delete(browserTab.id);
  await assert.rejects(tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' }), error => {
    assert.equal(error.code,'NO_SUCH_TAB');
    return true;
  });
});

// --- Group-locatable title marker (AC-1..AC-8) ---
const TITLE_PREFIX = '⏸ 需人工 · ';
const TITLE_MARK = '⏸ 需人工';
const pageTitle = tab => tab.dom.window.document.title;
const rawTitle = tab => tab.dom.window.document.querySelector('title')?.textContent ?? pageTitle(tab);
const storedBindings = async host => (await host.chrome.storage.session.get('bindings')).bindings || [];
const setTitle = (tab, title) => { tab.dom.window.document.title = title; };

test('AC-1 handoff marks the tab title and resume restores it', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Research desk');
  const handed = await tabs.execute('first','handoff');
  assert.equal(handed.mode,'human');
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Research desk');
  const [binding] = await storedBindings(host);
  assert.equal(binding.mode,'human');
  assert.equal(binding.titleOriginal,'Research desk');
  const resumed = await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  assert.equal(resumed.mode,'agent');
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), 'Research desk');
  assert.deepEqual(host.focus,[]);
});

test('AC-1 empty original title renders the bare marker and restores empty', async context => {
  const { tabs,browserTab } = await fixture(context);
  assert.equal(pageTitle(browserTab),'');
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), TITLE_MARK);
  await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), '');
});

test('AC-1 challenge, dock switch, handoffAll, download, permission loss and SW restore all mark titles', async context => {
  // challenge auto-handoff
  {
    const { tabs,browserTab } = await fixture(context);
    setTitle(browserTab,'Challenge page');
    const challenge = browserTab.dom.window.document.createElement('div');
    challenge.className = 'captcha-panel';
    browserTab.dom.window.document.body.append(challenge);
    await assert.rejects(tabs.execute('first','snapshot'), error => error.code === 'CHALLENGE');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Challenge page');
  }
  // page dock switch
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Dock page');
    await switchMode(tabs,host,browserTab,'first','agent');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Dock page');
  }
  // handoffAll
  {
    const { tabs,browserTab } = await fixture(context);
    setTitle(browserTab,'All page');
    await tabs.handoffAll();
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'All page');
  }
  // download block handoff
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Download page');
    await clickDownload(tabs,browserTab);
    const item = host.downloads.create({ url:'https://fixture.test/files/report.pdf', referrer:'https://fixture.test/' });
    await until(() => !host.downloads.items.has(item.id));
    assert.equal((await tabs.inventory())[0].mode,'human');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Download page');
  }
  // permission loss
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Permission page');
    host.chrome.permissions.contains = async () => false;
    host.chrome.permissions.onRemoved.fire();
    await until(async () => (await tabs.inventory())[0]?.mode === 'human');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Permission page');
  }
});

test('AC-1 agent tabs keep their title and non-injectable or failing title work is skipped without errors', async context => {
  {
    const { tabs,browserTab } = await fixture(context);
    setTitle(browserTab,'Agent page');
    await tabs.execute('first','snapshot');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), 'Agent page');
  }
  // restricted URL: handoff still succeeds, title untouched
  {
    const { tabs,browserTab } = await fixture(context);
    setTitle(browserTab,'Restricted page');
    browserTab.url = 'chrome://settings';
    const handed = await tabs.execute('first','handoff');
    assert.equal(handed.mode,'human');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), 'Restricted page');
  }
  // executeScript and page control failures: handoff succeeds, title skipped
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Broken page');
    const send = host.chrome.tabs.sendMessage;
    host.chrome.tabs.sendMessage = async (id,msg) => {
      if (msg?.type === 'page') throw new Error('page gone');
      return send(id,msg);
    };
    host.chrome.scripting.executeScript = async () => { throw new Error('Cannot access contents of url'); };
    const handed = await tabs.execute('first','handoff');
    assert.equal(handed.mode,'human');
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), 'Broken page');
  }
});

test('AC-1 concurrent handoff and page title change end with a single prefix', async context => {
  const { tabs,browserTab } = await fixture(context);
  setTitle(browserTab,'Before');
  const handed = tabs.execute('first','handoff');
  setTitle(browserTab,'During');
  await handed;
  await tabs.titlesSettled();
  await until(() => pageTitle(browserTab) === TITLE_PREFIX + 'During');
  const title = pageTitle(browserTab);
  assert.equal(title.startsWith(TITLE_PREFIX), true);
  assert.equal(title.slice(TITLE_PREFIX.length).startsWith(TITLE_MARK), false);
});

test('AC-2 restore uses the stripped current page title when persistence is stale, and leaves unmarked titles alone', async context => {
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Original');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    // Simulate a lost title-changed report: page changes without updating storage.
    const bindings = await storedBindings(host);
    bindings[0].titleOriginal = 'Stale';
    await host.chrome.storage.session.set({ bindings });
    setTitle(browserTab, TITLE_PREFIX + 'Bar');
    await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
    await tabs.titlesSettled();
    assert.equal(pageTitle(browserTab), 'Bar');
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Unmarked');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    // Remove the prefix out of band before restoring: restore must not rewrite an unmarked title.
    setTitle(browserTab,'Plain');
    // Disconnect the observer first by sending a direct restore through the page channel.
    await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'w', seq:99, action:'restore', session:'first' });
    assert.equal(pageTitle(browserTab), 'Plain');
  }
});

test('AC-2 failed resume keeps human mode and marked title; title message failure is the known degradation', async context => {
  {
    const { tabs,connection,browserTab } = await fixture(context);
    setTitle(browserTab,'Keep me');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    connection.online = false;
    await assert.rejects(tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' }),/offline/i);
    await tabs.titlesSettled();
    assert.equal((await tabs.inventory())[0].mode,'human');
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Keep me');
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Origin page');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    browserTab.url = 'https://other.test/page';
    await assert.rejects(tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' }), error => error.code === 'ORIGIN_MISMATCH');
    await tabs.titlesSettled();
    assert.equal((await tabs.inventory())[0].mode,'human');
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Origin page');
  }
  {
    // Known degradation: mode becomes agent, but a failed title restore leaves the prefix.
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Degraded');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    const send = host.chrome.tabs.sendMessage;
    host.chrome.tabs.sendMessage = async (id,msg) => {
      if (msg?.type === 'title') throw new Error('title channel failed');
      return send(id,msg);
    };
    const resumed = await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
    assert.equal(resumed.mode,'agent');
    await tabs.titlesSettled();
    assert.equal((await tabs.inventory())[0].mode,'agent');
    assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Degraded');
    host.chrome.tabs.sendMessage = send;
  }
});

test('AC-3 repeated handoff, apply and restore are idempotent and never stack prefixes', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Title');
  await tabs.execute('first','handoff');
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Title');
  assert.equal((await storedBindings(host))[0].titleOriginal,'Title');
  // Duplicate page-level apply keeps one prefix.
  await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'w', seq:50, action:'apply', original:'Title' });
  await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'w', seq:51, action:'apply', original:'Title' });
  assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Title');
  // Duplicate restore is harmless.
  await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'w', seq:52, action:'restore' });
  await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'w', seq:53, action:'restore' });
  assert.equal(pageTitle(browserTab), 'Title');
});

test('AC-3 page titles that already start with the marker are stripped once', async context => {
  const cases = [
    [TITLE_PREFIX + '真标题','真标题', TITLE_PREFIX + '真标题'],
    [TITLE_MARK,'', TITLE_MARK],
    [TITLE_MARK + ' 正文',' 正文', TITLE_PREFIX + ' 正文']
  ];
  for (const [initial, expectedOriginal, expectedMarked] of cases) {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab, initial);
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    assert.equal(rawTitle(browserTab), expectedMarked);
    assert.equal((await storedBindings(host))[0].titleOriginal, expectedOriginal);
    await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
    await tabs.titlesSettled();
    assert.equal(rawTitle(browserTab), expectedOriginal);
  }
});

test('AC-4 page title changes while human re-prefix and persist the new original', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Original');
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  setTitle(browserTab,'Changed');
  await until(async () => rawTitle(browserTab) === TITLE_PREFIX + 'Changed');
  await tabs.titlesSettled();
  assert.equal((await storedBindings(host))[0].titleOriginal,'Changed');
  // Replacing the <title> node is also observed.
  const { document } = browserTab.dom.window;
  document.head.querySelector('title')?.remove();
  const replacement = document.createElement('title');
  replacement.textContent = 'Replaced';
  document.head.append(replacement);
  await until(async () => rawTitle(browserTab) === TITLE_PREFIX + 'Replaced');
  await tabs.titlesSettled();
  assert.equal((await storedBindings(host))[0].titleOriginal,'Replaced');
  await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs.titlesSettled();
  assert.equal(rawTitle(browserTab),'Replaced');
  // After restore the observer is detached: page title changes are left alone.
  setTitle(browserTab,'After restore');
  await new Promise(resolve => setTimeout(resolve,30));
  assert.equal(rawTitle(browserTab),'After restore');
});

test('AC-4 long and control-character titles are sanitized and bounded on both paths', async context => {
  const long = 'a'.repeat(1000) + '\u0000\u0007' + 'b'.repeat(4000);
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab, long);
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    const marked = rawTitle(browserTab);
    assert.equal(marked.length, TITLE_PREFIX.length + 2000);
    assert.equal(marked.slice(TITLE_PREFIX.length), 'a'.repeat(1000) + '  ' + 'b'.repeat(998));
    assert.doesNotMatch(marked, /[\u0000-\u001f]/);
    const [binding] = await storedBindings(host);
    assert.equal(binding.titleOriginal.length, 2000);
    assert.equal(binding.titleOriginal, 'a'.repeat(1000) + '  ' + 'b'.repeat(998));
    const size = JSON.stringify(await storedBindings(host)).length;
    assert.ok(size < 6000, `storage grew to ${size}`);
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Small');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    const ok = await tabs.updateTitle({ type:'title-changed', session:'first', title:long },
      { id:host.chrome.runtime.id, tab:browserTab, url:browserTab.url, frameId:0 });
    assert.equal(ok, true);
    await tabs.titlesSettled();
    const [binding] = await storedBindings(host);
    assert.equal(binding.titleOriginal.length, 2000);
    assert.doesNotMatch(binding.titleOriginal, /[\u0000-\u001f]/);
    assert.ok(JSON.stringify(await storedBindings(host)).length < 6000);
  }
});

test('AC-5 human navigation marks the new document and agent navigation does not', async context => {
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Original');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    await host.chrome.tabs.update(browserTab.id,{ url:'https://fixture.test/next' });
    setTitle(browserTab,'New page');
    await until(async () => rawTitle(browserTab) === TITLE_PREFIX + 'New page');
    await tabs.titlesSettled();
    assert.equal((await storedBindings(host))[0].titleOriginal,'New page');
    await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
    await tabs.titlesSettled();
    assert.equal(rawTitle(browserTab),'New page');
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Original');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    await host.chrome.tabs.update(browserTab.id,{ url:'https://other.test/page' });
    setTitle(browserTab,'Cross page');
    await until(async () => rawTitle(browserTab) === TITLE_PREFIX + 'Cross page');
    await tabs.titlesSettled();
    assert.equal((await storedBindings(host))[0].titleOriginal,'Cross page');
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Agent');
    await tabs.execute('first','snapshot');
    await host.chrome.tabs.update(browserTab.id,{ url:'https://fixture.test/next' });
    setTitle(browserTab,'Agent next');
    await new Promise(resolve => setTimeout(resolve,30));
    await tabs.titlesSettled();
    assert.equal(rawTitle(browserTab),'Agent next');
  }
});

test('AC-5 failed injection on navigation does not block handoff and recovers on the next injectable navigation', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Before');
  const execute = host.chrome.scripting.executeScript;
  host.chrome.scripting.executeScript = async () => { throw new Error('Cannot access contents'); };
  const handed = await tabs.execute('first','handoff');
  assert.equal(handed.mode,'human');
  await tabs.titlesSettled();
  assert.equal(rawTitle(browserTab),'Before');
  host.chrome.scripting.executeScript = execute;
  await host.chrome.tabs.update(browserTab.id,{ url:'https://other.test/page' });
  setTitle(browserTab,'Recovered');
  await until(async () => rawTitle(browserTab) === TITLE_PREFIX + 'Recovered');
  await tabs.titlesSettled();
});

test('AC-6 SW restart restores human title, re-injects, normalizes bindings and restores on resume', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Original');
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  // Second SW instance on the same chrome state.
  const events2 = [];
  const tabs2 = new ManagedTabs(host.chrome,{ notify:event => events2.push(event), connected:() => true });
  host.chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type !== 'title-changed') return;
    tabs2.updateTitle(msg, sender).then(updated => respond({ updated }), error => respond({ error:error.message }));
    return true;
  });
  await tabs2.titlesSettled();
  assert.equal(rawTitle(browserTab), TITLE_PREFIX + 'Original');
  await tabs2.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs2.titlesSettled();
  assert.equal(rawTitle(browserTab), 'Original');
  assert.equal((await storedBindings(host))[0].titleOriginal,'Original');
  assert.equal((await storedBindings(host))[0].mode,'agent');
});

test('AC-6 bindings with missing or non-string titleOriginal normalize to empty and reconcile with the page', async context => {
  for (const bad of [undefined, 123, null]) {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Seed');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    const bindings = await storedBindings(host);
    if (bad === undefined) delete bindings[0].titleOriginal;
    else bindings[0].titleOriginal = bad;
    await host.chrome.storage.session.set({ bindings });
    const tabs2 = new ManagedTabs(host.chrome,{ notify:()=>{}, connected:() => true });
    host.chrome.runtime.onMessage.addListener((msg, sender, respond) => {
      if (msg?.type !== 'title-changed') return;
      tabs2.updateTitle(msg, sender).then(updated => respond({ updated }), error => respond({ error:error.message }));
      return true;
    });
    await tabs2.titlesSettled();
    await until(async () => typeof (await storedBindings(host))[0].titleOriginal === 'string');
    assert.equal(rawTitle(browserTab), TITLE_PREFIX + 'Seed');
    assert.equal((await storedBindings(host))[0].titleOriginal,'Seed');
  }
});

test('AC-6 duplicate injection keeps one observer and close removes the binding with no further sendMessage', async context => {
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Single observer');
    const { window } = browserTab.dom;
    const callbacks = [];
    const OriginalObserver = window.MutationObserver;
    window.MutationObserver = class extends OriginalObserver {
      constructor(callback) { super(callback); callbacks.push(callback.name); }
    };
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    const titleObservers = () => callbacks.filter(name => name === 'onMutation').length;
    assert.equal(titleObservers(), 1);
    // Re-injecting the script and re-sending apply must not add another observer.
    await host.chrome.scripting.executeScript({ target:{ tabId:browserTab.id }, files:['title.js'] });
    await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'dup', seq:10, action:'apply', original:'Single observer' });
    await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker:'dup', seq:11, action:'apply', original:'Single observer' });
    assert.equal(titleObservers(), 1);
    let calls = 0;
    const update = tabs.updateTitle.bind(tabs);
    tabs.updateTitle = (...args) => { calls++; return update(...args); };
    setTitle(browserTab,'One report');
    await until(async () => rawTitle(browserTab) === TITLE_PREFIX + 'One report');
    await tabs.titlesSettled();
    assert.equal(calls, 1);
    assert.equal(titleObservers(), 1);
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Closing');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    let sends = 0;
    const send = host.chrome.tabs.sendMessage;
    host.chrome.tabs.sendMessage = async (id,msg) => { if (id === browserTab.id) sends++; return send(id,msg); };
    await tabs.execute('first','close');
    await tabs.titlesSettled();
    assert.deepEqual(await storedBindings(host), []);
    const afterClose = sends;
    await new Promise(resolve => setTimeout(resolve,30));
    assert.equal(sends, afterClose);
    const stale = await tabs.updateTitle({ type:'title-changed', session:'first', title:'Ghost' },
      { id:host.chrome.runtime.id, tab:browserTab, url:browserTab.url, frameId:0 });
    assert.equal(stale, false);
  }
});

test('AC-7 title work never focuses or activates tabs or windows', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  host.focus.length = 0;
  setTitle(browserTab,'Focus check');
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs.titlesSettled();
  assert.deepEqual(host.focus,[]);
});

test('AC-8 suspended title messages do not block handoff or resume and titlesSettled bounds the wait', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Suspended');
  const send = host.chrome.tabs.sendMessage;
  let controls = 0;
  host.chrome.tabs.sendMessage = async (id,msg) => {
    if (msg?.type === 'title') return new Promise(() => {});
    if (msg?.type === 'page' && msg.action === 'control') controls++;
    return send(id,msg);
  };
  const started = Date.now();
  const handed = await tabs.execute('first','handoff');
  const handoffMs = Date.now() - started;
  assert.equal(handed.mode,'human');
  assert.ok(handoffMs < 1000, `handoff took ${handoffMs}ms`);
  assert.ok(controls > 0);
  // The title task is still pending when the command finishes.
  assert.equal(rawTitle(browserTab),'Suspended');
  const settleStart = Date.now();
  await tabs.titlesSettled();
  const settleMs = Date.now() - settleStart;
  assert.ok(settleMs >= 1800 && settleMs < 3500, `titlesSettled took ${settleMs}ms`);
  assert.equal(rawTitle(browserTab),'Suspended');
  host.chrome.tabs.sendMessage = send;
  const resumed = await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  assert.equal(resumed.mode,'agent');
  await tabs.titlesSettled();
  assert.equal(rawTitle(browserTab),'Suspended');
});

test('AC-8 forged title-changed messages are rejected while cross-origin human reports are accepted', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Original');
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  const sender = { id:host.chrome.runtime.id, tab:browserTab, url:'https://other.test/page', frameId:0 };
  const sendRuntime = (msg, from) => new Promise(resolve => {
    host.chrome.runtime.onMessage.fire(msg, from, resolve);
  });
  // Cross-origin sender.url is accepted through the runtime path.
  assert.deepEqual(await sendRuntime({ type:'title-changed', session:'first', title:'Cross origin' }, sender), { updated:true });
  assert.equal((await storedBindings(host))[0].titleOriginal,'Cross origin');
  const invalid = [
    [{ type:'title-changed', session:'first', title:'A' }, { ...sender, id:'other' }],
    [{ type:'title-changed', session:'first', title:'B' }, { ...sender, tab:{ id:999 } }],
    [{ type:'title-changed', session:'first', title:'C' }, { ...sender, frameId:1 }],
    [{ type:'title-changed', session:'nope', title:'D' }, sender],
    [{ type:'other', session:'first', title:'E' }, sender],
    [{ type:'title-changed', session:'first', title:42 }, sender]
  ];
  for (const [msg, from] of invalid)
    assert.equal(await tabs.updateTitle(msg, from), false);
  assert.equal((await storedBindings(host))[0].titleOriginal,'Cross origin');
  await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs.titlesSettled();
  assert.deepEqual(await sendRuntime({ type:'title-changed', session:'first', title:'Agent mode' }, sender), { updated:false });
  assert.equal((await storedBindings(host))[0].titleOriginal,'Cross origin');
});

test('AC-8 title sequence numbers are finite, strictly increasing, and stale page messages are dropped', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Sequenced');
  const send = host.chrome.tabs.sendMessage;
  const sent = [];
  host.chrome.tabs.sendMessage = async (id,msg) => {
    if (msg?.type === 'title') sent.push({ ...msg });
    return send(id,msg);
  };
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs.titlesSettled();
  await tabs.execute('first','handoff');
  await tabs.titlesSettled();
  assert.deepEqual(sent.map(msg => msg.action), ['apply','restore','apply']);
  for (const msg of sent) assert.equal(Number.isFinite(msg.seq), true);
  assert.ok(sent[0].seq < sent[1].seq && sent[1].seq < sent[2].seq);
  const worker = sent[0].worker;
  assert.ok(sent.every(msg => msg.worker === worker));
  // A late message with a lower seq is ignored by the page.
  const stale = await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker, seq:0, action:'restore', session:'first' });
  assert.equal(stale.value.stale, true);
  assert.equal(rawTitle(browserTab), TITLE_PREFIX + 'Sequenced');
  const fresh = await host.chrome.tabs.sendMessage(browserTab.id, { type:'title', worker, seq:999, action:'restore', session:'first' });
  assert.equal(fresh.value.ok, true);
  assert.equal(rawTitle(browserTab), 'Sequenced');
  host.chrome.tabs.sendMessage = send;
});

test('AC-8 rapid human to agent switching interleaved with navigation ends unmarked', async context => {
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Rapid');
    const handing = tabs.execute('first','handoff');
    const resuming = tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
    await Promise.all([handing,resuming]);
    await tabs.titlesSettled();
    assert.equal((await tabs.inventory())[0].mode,'agent');
    assert.equal(rawTitle(browserTab),'Rapid');
  }
  {
    const { tabs,host,browserTab } = await fixture(context);
    setTitle(browserTab,'Nav race');
    await tabs.execute('first','handoff');
    await tabs.titlesSettled();
    const resuming = tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
    await host.chrome.tabs.update(browserTab.id,{ url:'https://fixture.test/next' });
    setTitle(browserTab,'New doc');
    await resuming;
    await tabs.titlesSettled();
    await new Promise(resolve => setTimeout(resolve,30));
    assert.equal((await tabs.inventory())[0].mode,'agent');
    assert.equal(rawTitle(browserTab),'New doc');
  }
});

test('interrupt aborts an in-flight wait at once, marks the title and restores cleanly', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  setTitle(browserTab,'Long wait');
  const started = Date.now();
  const waiting = tabs.execute('first','wait',{ condition:'time', value:'5000' });
  await new Promise(resolve => setTimeout(resolve, 20));
  const result = await tabs.execute('first','interrupt');
  assert.deepEqual(result, { mode:'human', interrupted:true, tabId:browserTab.id });
  await assert.rejects(waiting, error => error.code === 'INTERRUPTED');
  assert.ok(Date.now() - started < 1000, 'interrupt must not wait out the command');
  assert.deepEqual(await tabs.inventory(), [{ id:'first', mode:'human' }]);
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), TITLE_PREFIX + 'Long wait');
  // Already human: a second interrupt is a no-op that reports the current control state.
  const again = await tabs.execute('first','interrupt');
  assert.deepEqual(again, { mode:'human', interrupted:false, tabId:browserTab.id });
  await tabs.execute('first','resume',{ expectOrigin:'https://fixture.test' });
  await tabs.titlesSettled();
  assert.equal(pageTitle(browserTab), 'Long wait');
});

test('interrupt aborts a paused element action without waiting for it to finish', async context => {
  const { tabs,host,browserTab } = await fixture(context);
  const ref = field(await tabs.execute('first','snapshot'));
  const held = browserTab.cdp.pauseAction('fill');
  context.after(held.release);
  const filling = tabs.execute('first','fill',{ ref, text:'Late' });
  await held.entered;
  const result = await tabs.execute('first','interrupt');
  assert.equal(result.mode,'human');
  assert.equal(result.interrupted,true);
  await assert.rejects(filling, error => error.code === 'INTERRUPTED');
  held.release();
  await assert.rejects(tabs.execute('first','fill',{ ref, text:'After' }),/Human has control/);
});

test('upload reaches the page through the tab interface and sets the input', async context => {
  const { tabs,browserTab } = await fixture(context);
  const { document } = browserTab.dom.window;
  document.querySelector('main').insertAdjacentHTML('beforeend','<input type="file" id="cv">');
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-tab-upload-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cv.pdf');
  writeFileSync(path, 'resume');
  assert.deepEqual(await tabs.execute('first','upload',{ selector:'#cv', files:[path] }), { files:1 });
  const input = document.querySelector('#cv');
  assert.equal(input.files.length, 1);
  assert.equal(input.files[0].name, 'cv.pdf');
  await assert.rejects(tabs.execute('first','upload',{ selector:'#missing', files:[path] }),
    error => error.code === 'INVALID_SELECTOR');
});
