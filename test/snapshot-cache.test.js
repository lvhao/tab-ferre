// T1: frame discovery is cached per document and invalidated by frame events, document
// changes and failed frame AX reads. The CDP call counts are asserted directly: a cache that
// still pays Page.getFrameTree on every snapshot passes every node assertion but fails here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage } from '../extension/native-page.js';
import { ManagedTabs } from '../extension/managed-tabs.js';
import { createWorkspace } from '../src/workspace.js';
import { lifecyclePolicy } from '../src/lifecycle.js';
import { cdpFixture } from './cdp-fixture.js';
import { chromeFixture } from './chrome-fixture.js';

function pageFixture(context, html, { origin = 'https://fixture.test', intercept } = {}) {
  const dom = new JSDOM(`<title>Fixture</title><main>${html}</main>`, { url:origin, runScripts:'outside-only' });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window), state = { document:'document-1' };
  const verify = async identity => {
    if (identity.document !== state.document) throw new Error('Document changed; take a fresh snapshot');
  };
  const holder = {};
  const send = async (method, args = {}) => {
    await intercept?.(method, args, holder.page);
    return cdp.send(method, args);
  };
  const page = holder.page = new NativePage(send, verify, dom.window.location.origin);
  return { win:dom.window, cdp, state, verify, page, identity:() => ({ document:state.document }) };
}

function childFixture(context, html, url) {
  const dom = new JSDOM(`<title>Child</title>${html}`, { url, runScripts:'outside-only' });
  context.after(() => dom.window.close());
  return dom.window;
}

async function managedFixture(context) {
  const host = chromeFixture(), events = [], connection = { online:true };
  await host.chrome.storage.local.set({ config:{ port:17373 } });
  const tabs = new ManagedTabs(host.chrome, { notify:event => events.push(event), connected:() => connection.online }, {});
  context.after(async () => {
    connection.online = false;
    for (const tab of host.tabs.values()) tab.cdp?.resumeAction?.();
    await tabs.handoffAll();
    await host.close();
  });
  await tabs.execute('first', 'open', { url:'https://fixture.test' });
  return { host, tabs, browserTab:[...host.tabs.values()][0] };
}

const count = (cdp, method, frameId) => cdp.calls.filter(call => call.method === method &&
  (frameId === undefined || call.args.frameId === frameId)).length;

test('AC-1.1: a second snapshot of the same document reuses frames and reads one AX tree', async context => {
  const f = pageFixture(context, '<h1>Desk</h1><button>Read</button><a href="/n">Note</a>');
  const first = await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 1, 'the first snapshot discovers frames');
  f.cdp.calls.length = 0;
  const second = await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 0, 'the cached tree is not fetched again');
  assert.equal(count(f.cdp, 'DOM.getFrameOwner'), 0, 'frame owners are already known');
  assert.equal(count(f.cdp, 'Accessibility.enable'), 0, 'Accessibility.enable is not repeated');
  assert.equal(count(f.cdp, 'Accessibility.getFullAXTree'), 1, 'only the AX tree is read');
  assert.deepEqual(second.nodes, first.nodes, 'nodes and refs are unchanged per node');
  assert.deepEqual(second, first, 'document, title, URL and frame are unchanged');
});

test('AC-1.2: iframe frames are discovered once and reused on the next snapshot', async context => {
  const f = pageFixture(context, '<iframe title="Same"></iframe><iframe title="Cross"></iframe>');
  const same = childFixture(context, '<button>Same action</button>', 'https://fixture.test/child');
  const cross = childFixture(context, '<button>Cross action</button>', 'https://cross.test/child');
  const [sameOwner, crossOwner] = f.win.document.querySelectorAll('iframe');
  f.cdp.addFrame({ id:'frame-2', url:'https://fixture.test/child', document:same.document, owner:sameOwner });
  f.cdp.addFrame({ id:'frame-3', url:'https://cross.test/child', document:cross.document, owner:crossOwner });
  const first = await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'DOM.getFrameOwner'), 2, 'one owner lookup per child frame');
  assert.deepEqual(f.cdp.calls.filter(call => call.method === 'Page.createIsolatedWorld').map(call => call.args.frameId),
    ['frame-1', 'frame-2', 'frame-3'], 'the first snapshot opens one world per frame');
  f.cdp.calls.length = 0;
  const second = await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 0);
  assert.equal(count(f.cdp, 'DOM.getFrameOwner'), 0);
  assert.equal(count(f.cdp, 'Page.createIsolatedWorld'), 0, 'isolated worlds survive the cache hit');
  assert.equal(count(f.cdp, 'Accessibility.getFullAXTree'), 3, 'every frame AX tree is still read');
  assert.deepEqual(second.nodes, first.nodes);
  assert.ok(second.nodes.some(node => node.name === 'Same action' && node.frame === 'frame-2'));
  assert.ok(second.nodes.some(node => node.name === 'Cross action' && node.frame === 'frame-3'));
});

test('AC-1.3: frame events dirty the current tab and the next snapshot rediscovers', async context => {
  const { host, tabs, browserTab } = await managedFixture(context);
  await tabs.execute('first', 'snapshot');
  const child = childFixture(context, '<button>Child action</button>', 'https://child.test/');
  const owner = browserTab.dom.window.document.createElement('iframe');
  browserTab.dom.window.document.querySelector('main').append(owner);
  browserTab.cdp.addFrame({ id:'frame-2', url:'https://child.test/', document:child.document, owner });
  browserTab.cdp.calls.length = 0;
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.frameAttached', { frameId:'frame-2', parentFrameId:'frame-1' });
  const attached = await tabs.execute('first', 'snapshot');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1, 'frameAttached invalidates the cached tree');
  assert.ok(attached.nodes.some(node => node.name === 'Child action' && node.frame === 'frame-2'),
    'the next snapshot includes the attached frame');

  browserTab.cdp.calls.length = 0;
  browserTab.cdp.frames.delete('frame-2');
  browserTab.cdp.trees.delete('frame-2');
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.frameDetached', { frameId:'frame-2', reason:'remove' });
  const detached = await tabs.execute('first', 'snapshot');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1, 'frameDetached invalidates the cached tree');
  assert.ok(!detached.nodes.some(node => node.frame === 'frame-2'), 'the detached frame is gone');

  browserTab.cdp.calls.length = 0;
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.frameNavigated', {
    frame:{ id:'frame-1', url:'https://fixture.test/next' }
  });
  await tabs.execute('first', 'snapshot');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1, 'frameNavigated invalidates the cached tree');
});

test('AC-1.4: a frame event on another tab leaves this tab cached', async context => {
  const { host, tabs, browserTab } = await managedFixture(context);
  await tabs.execute('second', 'open', { url:'https://fixture.test/other' });
  const other = [...host.tabs.values()].find(tab => tab !== browserTab);
  await tabs.execute('first', 'snapshot');
  await tabs.execute('second', 'snapshot');
  other.cdp.calls.length = 0;
  browserTab.cdp.calls.length = 0;
  host.chrome.debugger.onEvent.fire({ tabId:other.id }, 'Page.frameAttached', { frameId:'frame-2', parentFrameId:'frame-1' });
  // Positive control: the event reached the tab it belongs to.
  await tabs.execute('second', 'snapshot');
  assert.equal(count(other.cdp, 'Page.getFrameTree'), 1, 'the owning tab rediscovers');
  const first = await tabs.execute('first', 'snapshot');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 0, 'the other tab stays cached');
  assert.equal(first.url, 'https://fixture.test/');
});

test('AC-1.5: reload, back and forward rediscover frames and old refs are stale', async context => {
  const { tabs, browserTab } = await managedFixture(context);
  const first = await tabs.execute('first', 'snapshot');
  const button = first.nodes.find(node => node.role === 'button');
  await tabs.execute('first', 'reload');
  browserTab.cdp.calls.length = 0;
  await assert.rejects(tabs.execute('first', 'click', { ref:button.ref }),
    /Stale or disabled ref; take a fresh snapshot/);
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1,
    'the first action after reload discovers the new document frames');
  const reloaded = await tabs.execute('first', 'snapshot');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1, 'the snapshot reuses that discovery');
  assert.notEqual(reloaded.nodes.find(node => node.role === 'button').ref, button.ref,
    'a fresh document issues fresh refs');

  await tabs.execute('first', 'navigate', { url:'https://fixture.test/next' });
  assert.equal((await tabs.execute('first', 'snapshot')).url, 'https://fixture.test/next');
  browserTab.cdp.calls.length = 0;
  const back = await tabs.execute('first', 'back');
  assert.equal(back.url, 'https://fixture.test/');
  assert.equal((await tabs.execute('first', 'snapshot')).url, 'https://fixture.test/');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1, 'back rediscovers frames for the new document');
  browserTab.cdp.calls.length = 0;
  const forward = await tabs.execute('first', 'forward');
  assert.equal(forward.url, 'https://fixture.test/next');
  assert.equal((await tabs.execute('first', 'snapshot')).url, 'https://fixture.test/next');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 1, 'forward rediscovers frames for the new document');
});

test('AC-1.5: a document change with the same tab rediscovers on the next snapshot', async context => {
  const f = pageFixture(context, '<button>Read</button>');
  const first = await f.page.snapshot(f.identity());
  f.state.document = 'document-2';
  f.cdp.calls.length = 0;
  const second = await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 1, 'a new document is not served from the cache');
  assert.notEqual(second.nodes.find(node => node.role === 'button').ref,
    first.nodes.find(node => node.role === 'button').ref);
});

test('AC-1.6: a same-document navigation updates the URL without rediscovery', async context => {
  const { host, tabs, browserTab } = await managedFixture(context);
  const first = await tabs.execute('first', 'snapshot');
  assert.equal(first.url, 'https://fixture.test/');
  browserTab.cdp.calls.length = 0;
  host.chrome.debugger.onEvent.fire({ tabId:browserTab.id }, 'Page.navigatedWithinDocument', {
    frameId:'frame-1', url:'https://fixture.test/pushed?tab=1'
  });
  const pushed = await tabs.execute('first', 'snapshot');
  assert.equal(pushed.url, 'https://fixture.test/pushed?tab=1', 'pushState updates the snapshot URL');
  assert.equal(count(browserTab.cdp, 'Page.getFrameTree'), 0, 'pushState does not invalidate the frame tree');
  assert.deepEqual(pushed.nodes, first.nodes);
});

test('AC-1.7: a failed child AX read marks that frame unavailable and retries next time', async context => {
  let fail = true;
  const f = pageFixture(context, '<h1>Desk</h1><iframe title="Child"></iframe>', {
    intercept: async (method, args) => {
      if (fail && method === 'Accessibility.getFullAXTree' && args.frameId === 'frame-2')
        throw new Error('Child AX unavailable');
    }
  });
  const child = childFixture(context, '<button>Child action</button>', 'https://fixture.test/child');
  const owner = f.win.document.querySelector('iframe');
  f.cdp.addFrame({ id:'frame-2', url:'https://fixture.test/child', document:child.document, owner });
  const first = await f.page.snapshot(f.identity());
  const iframe = first.nodes.find(node => node.role === 'Iframe');
  assert.equal(iframe.frameUnavailable, true, 'the owner is flagged, not the whole snapshot');
  assert.ok(!first.nodes.some(node => node.name === 'Child action'));
  assert.ok(first.nodes.some(node => node.name === 'Desk'), 'the top frame is complete');
  fail = false;
  f.cdp.calls.length = 0;
  const second = await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 1, 'a failed frame read leaves the cache dirty');
  assert.equal(count(f.cdp, 'Accessibility.getFullAXTree', 'frame-2'), 1, 'the frame is retried exactly once');
  assert.ok(second.nodes.some(node => node.name === 'Child action' && node.frame === 'frame-2'));
  assert.equal(second.nodes.find(node => node.role === 'Iframe').frameUnavailable, undefined);
});

test('AC-1.8: frames=top never reads child AX trees, cached or not', async context => {
  const f = pageFixture(context, '<iframe title="Same"></iframe><iframe title="Cross"></iframe>');
  const same = childFixture(context, '<button>Same action</button>', 'https://fixture.test/child');
  const cross = childFixture(context, '<button>Cross action</button>', 'https://cross.test/child');
  const [sameOwner, crossOwner] = f.win.document.querySelectorAll('iframe');
  f.cdp.addFrame({ id:'frame-2', url:'https://fixture.test/child', document:same.document, owner:sameOwner });
  f.cdp.addFrame({ id:'frame-3', url:'https://cross.test/child', document:cross.document, owner:crossOwner });
  await f.page.snapshot(f.identity());
  f.cdp.calls.length = 0;
  const cached = await f.page.snapshot(f.identity(), true, { frames:'top' });
  assert.deepEqual(f.cdp.calls.filter(call => call.method === 'Accessibility.getFullAXTree').map(call => call.args.frameId),
    ['frame-1'], 'only the top tree is read from a warm cache');
  assert.ok(cached.nodes.every(node => node.frame === 'frame-1'));

  f.page.invalidateFrames();
  f.cdp.calls.length = 0;
  const cold = await f.page.snapshot(f.identity(), true, { frames:'top' });
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 1);
  assert.deepEqual(f.cdp.calls.filter(call => call.method === 'Accessibility.getFullAXTree').map(call => call.args.frameId),
    ['frame-1'], 'only the top tree is read after rediscovery');
  assert.ok(cold.nodes.every(node => node.frame === 'frame-1'));
});

test('a frame event that lands during discovery keeps the cache dirty', async context => {
  let once = true;
  const f = pageFixture(context, '<button>Read</button>', {
    intercept: (method, args, page) => {
      if (once && method === 'Page.getFrameTree' && page) { once = false; page.invalidateFrames(); }
    }
  });
  await f.page.snapshot(f.identity());
  f.cdp.calls.length = 0;
  await f.page.snapshot(f.identity());
  assert.equal(count(f.cdp, 'Page.getFrameTree'), 1, 'the in-flight invalidation is not lost');
});

// AC-1.9: the delta path is host-side and unchanged by the frame cache. The byte bound is
// asserted, not just the empty arrays: a delta that quietly repeats `nodes` fails here.
const owner = 'a'.repeat(32);
function memoryArchive() {
  const sessions = new Map();
  return {
    get(id) { return sessions.get(id); },
    all() { return [...sessions.values()]; },
    save(session) { sessions.set(session.id, session); },
    log(session, action, outcome = 'ok') { session.logs.push({ at:1, action, outcome }); this.save(session); },
    prune() {}
  };
}
function workspaceFixture() {
  let snapshot;
  const bridge = {
    ws: {},
    async call(session, action) {
      if (action === 'open') return { mode:'agent', windowId:1, keepLive:false };
      if (action === 'close') return { mode:'closed' };
      if (action === 'snapshot') return snapshot;
      return { ok:true };
    }
  };
  const workspace = createWorkspace({
    archive:memoryArchive(), bridge, policy:lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND:'2' }), now:() => 1000
  });
  return { workspace, setSnapshot: value => { snapshot = value; } };
}

test('AC-1.9: a no-change delta carries no nodes and stays under a fifth of the full reply', async context => {
  const { workspace, setSnapshot } = workspaceFixture();
  const opened = await workspace.open(owner, { url:'https://fixture.test/one', name:'perf', new_round:true }, 1000);
  const nodes = Array.from({ length:600 }, (_, index) => ({
    ref:`ref-${index}`, role:'link', name:`Note ${index}`, depth:0, frame:'frame-1'
  }));
  setSnapshot({ document:'document-1', title:'Fixture', url:'https://fixture.test/one',
    frame:'frame-1', selectedFrame:'frame-1', nodes, truncated:false });
  const full = await workspace.perform({ owner }, opened.id, 'snapshot', {});
  const delta = await workspace.perform({ owner }, opened.id, 'snapshot', { since:full.snapshotId });
  assert.equal(delta.delta, true);
  assert.deepEqual(delta.added, []);
  assert.deepEqual(delta.removed, []);
  assert.deepEqual(delta.changed, []);
  assert.equal('nodes' in delta, false, 'a delta never repeats nodes');
  assert.ok(JSON.stringify(delta).length < JSON.stringify(full).length * 0.2,
    `delta ${JSON.stringify(delta).length} bytes vs full ${JSON.stringify(full).length}`);
});
