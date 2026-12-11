import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage } from '../extension/native-page.js';
import { ManagedTabs } from '../extension/managed-tabs.js';
import { chromeFixture } from './chrome-fixture.js';
import { cdpFixture } from './cdp-fixture.js';

function fixture(context, html = '<form><input type="password" name="pw"><button>Sign in</button></form>',
  origin = 'https://fixture.test', options = {}) {
  const dom = new JSDOM(`<title>Fixture</title><main>${html}</main>`, { url: origin, runScripts: 'outside-only' });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window), state = { document: 'document-1' };
  const verify = async identity => {
    if (identity.document !== state.document) throw new Error('Document changed; take a fresh snapshot');
  };
  return {
    win: dom.window, cdp, state, verify,
    page: new NativePage(cdp.send, verify, dom.window.location.origin, options),
    identity: () => ({ document: state.document })
  };
}

const field = snapshot => snapshot.nodes.find(node => node.role === 'textbox').ref;

test('secretFill types into a top-frame password field and reports submitted', async context => {
  const typed = [];
  let pressed = false;
  const input = {
    async type(value, opts) {
      typed.push({ value, opts });
      f.win.document.querySelector('input').value = value;
      return [...value].length;
    },
    async press(key, opts) { pressed = key === 'Enter' && opts?.natural === true; return { ok: true }; }
  };
  const f = fixture(context, undefined, undefined, { input });
  const ref = field(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 'correct horse', submit: true });
  assert.deepEqual(result, { filled: true, submitted: true });
  assert.deepEqual(typed, [{ value: 'correct horse', opts: { natural: true } }]);
  assert.equal(pressed, true);
});

test('secretFill refuses a non-password element even when the ref is live', async context => {
  const f = fixture(context, '<input name="user">');
  const ref = field(await f.page.snapshot(f.identity()));
  await assert.rejects(
    f.page.secretFill(f.identity(), { ref, value: 'nope' }),
    /Sensitive input requires human control/
  );
});

test('secretFill refuses a read-only password field without typing', async context => {
  const typed = [];
  const input = { async type(value) { typed.push(value); return value.length; }, async press() { return { ok: true }; } };
  const f = fixture(context, '<input type="password" name="pw" readonly>', undefined, { input });
  const ref = field(await f.page.snapshot(f.identity()));
  await assert.rejects(
    f.page.secretFill(f.identity(), { ref, value: 'nope' }),
    error => error.code === 'SENSITIVE_FIELD_BLOCKED'
  );
  assert.deepEqual(typed, []);
  assert.equal(f.win.document.querySelector('input').value, '');
});

test('secretFill fails when the field does not keep the typed characters', async context => {
  const input = {
    async type(value) { return value.length; },
    async press() { return { ok: true }; }
  };
  const f = fixture(context, undefined, undefined, { input });
  const ref = field(await f.page.snapshot(f.identity()));
  await assert.rejects(
    f.page.secretFill(f.identity(), { ref, value: 'swallowed' }),
    error => error.code === 'ACTION_FAILED' && /did not retain/.test(error.message)
  );
});

test('secretFill refuses a detached password input with a stale-ref error', async context => {
  const f = fixture(context);
  const ref = field(await f.page.snapshot(f.identity()));
  f.win.document.querySelector('input').remove();
  await assert.rejects(f.page.secretFill(f.identity(), { ref, value: 'nope' }), /Stale/);
});

test('a password field inside a child frame is handed off instead of filled', async context => {
  const f = fixture(context, '<iframe title="Login"></iframe>');
  const frameEl = f.win.document.querySelector('iframe');
  const child = new JSDOM('<input type="password" name="child-pw">', {
    url: 'https://fixture.test/frame', runScripts: 'outside-only'
  });
  context.after(() => child.window.close());
  const childInput = child.window.document.querySelector('input');
  f.cdp.tree = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Top' }, ignored: false,
      frameId: 'frame-1', childIds: ['frame-node'] },
    { nodeId: 'frame-node', role: { value: 'Iframe' }, name: { value: 'Login' }, ignored: false,
      backendDOMNodeId: f.cdp.backend(frameEl) }
  ];
  f.cdp.addFrame({
    id: 'frame-2', parentId: 'frame-1', url: 'https://fixture.test/frame', owner: frameEl, document: child.window.document,
    tree: [
      { nodeId: 'child-root', role: { value: 'RootWebArea' }, name: { value: 'Child' }, ignored: false,
        frameId: 'frame-2', childIds: ['child-pw'] },
      { nodeId: 'child-pw', role: { value: 'textbox' }, name: { value: 'Password' }, ignored: false,
        backendDOMNodeId: f.cdp.backend(childInput) }
    ]
  });
  const snapshot = await f.page.snapshot(f.identity());
  const iframe = snapshot.nodes.find(node => node.role === 'Iframe');
  await f.page.frame(f.identity(), { ref: iframe.ref });
  const ref = snapshot.nodes.find(node => node.name === 'Password').ref;
  await assert.rejects(
    f.page.secretFill(f.identity(), { ref, value: 'nope' }),
    error => error.code === 'AUTH_FRAME_UNSUPPORTED'
  );
  assert.equal(childInput.value, '');
});

// --- managed-tabs token gate -------------------------------------------------

async function tabsFixture(context) {
  const host = chromeFixture({ downloads: false }), events = [], connection = { online: true };
  await host.chrome.storage.local.set({ config: { port: 17373 } });
  const tabs = new ManagedTabs(host.chrome, { notify: event => events.push(event), connected: () => connection.online }, {});
  context.after(async () => {
    connection.online = false;
    for (const tab of host.tabs.values()) tab.cdp?.resumeAction?.();
    await tabs.handoffAll();
    await host.close();
  });
  await tabs.execute('first', 'open', { url: 'https://fixture.test' });
  const browserTab = [...host.tabs.values()][0];
  return { host, tabs, browserTab };
}

test('a one-time fill token cannot be replayed through the tab interface', async context => {
  const { tabs } = await tabsFixture(context);
  const snapshot = await tabs.execute('first', 'snapshot');
  const ref = field(snapshot);
  const original = NativePage.prototype.secretFill;
  const calls = [];
  NativePage.prototype.secretFill = async function(identity, args) {
    calls.push({ ref: args.ref, value: args.value });
    return { filled: true };
  };
  context.after(() => { NativePage.prototype.secretFill = original; });
  await tabs.execute('first', 'secret_fill', { ref, value: 'one', fillToken: 'tok-single' });
  await assert.rejects(
    tabs.execute('first', 'secret_fill', { ref, value: 'two', fillToken: 'tok-single' }),
    error => error.code === 'AUTH_TOKEN_EXPIRED'
  );
  assert.equal(calls.length, 1);
});

test('a fill token replayed after its TTL is refused, not treated as new', async context => {
  const { tabs } = await tabsFixture(context);
  const snapshot = await tabs.execute('first', 'snapshot');
  const original = NativePage.prototype.secretFill;
  const calls = [];
  NativePage.prototype.secretFill = async function(identity, args) {
    calls.push(args.fillToken);
    return { filled: true };
  };
  context.after(() => { NativePage.prototype.secretFill = original; });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  context.after(() => { Date.now = realNow; });
  await tabs.execute('first', 'secret_fill', { ref: field(snapshot), value: 'one', fillToken: 'tok-expire' });
  now += 30_001;
  await assert.rejects(
    tabs.execute('first', 'secret_fill', { ref: field(snapshot), value: 'two', fillToken: 'tok-expire' }),
    error => error.code === 'AUTH_TOKEN_EXPIRED'
  );
  assert.equal(calls.length, 1);
});

test('a fill without a token is refused before the page is touched', async context => {
  const { tabs } = await tabsFixture(context);
  const snapshot = await tabs.execute('first', 'snapshot');
  const original = NativePage.prototype.secretFill;
  let calls = 0;
  NativePage.prototype.secretFill = async () => { calls++; return { filled: true }; };
  context.after(() => { NativePage.prototype.secretFill = original; });
  await assert.rejects(
    tabs.execute('first', 'secret_fill', { ref: field(snapshot), value: 'one' }),
    error => error.code === 'AUTH_TOKEN_EXPIRED'
  );
  assert.equal(calls, 0);
});
