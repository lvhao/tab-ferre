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
const password = snapshot => snapshot.nodes.filter(node => node.role === 'textbox').at(-1).ref;
// The login form QA's live run used: a username field and a password field in one form with
// a real submit button. Only the password field is filled by secret_fill.
const loginForm = '<form method="post" action="/submitted">' +
  '<input name="user" autocomplete="username">' +
  '<input type="password" name="pw" autocomplete="current-password">' +
  '<button id="submit" type="submit">Sign in</button></form>';

// The keyboard path a page receives. A fake must write the characters it was given, or a
// test would pass while the field stayed empty.
function typingInput({ onType, onDispatch } = {}) {
  const target = () => input.win.document.querySelector('input[type=password]');
  const input = {
    typed: [], pressed: 0, dispatched: [],
    async type(value, opts) {
      input.typed.push({ value, opts });
      if (onType) return onType(value, opts);
      target().value = value;
      return [...value].length;
    },
    async press() { input.pressed++; return { ok: true }; },
    async dispatch(method, args) {
      input.dispatched.push({ method, args });
      if (onDispatch) return onDispatch(method, args);
      if (method === 'Input.insertText') target().value = String(target().value ?? '') + args.text;
      return {};
    }
  };
  return input;
}

test('secretFill submits a username+password form once, without pressing Enter', async context => {
  const input = typingInput();
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  let submits = 0;
  f.win.document.querySelector('form').addEventListener('submit', event => {
    submits++;
    event.preventDefault();
  });
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 'correct horse', submit: true });
  assert.equal(result.filled, true);
  // A cancelled submit event is the page's own fetch login, not a submission.
  assert.equal(result.submitted, false);
  assert.equal(result.submit.code, 'SUBMIT_UNCONFIRMED');
  assert.equal(submits, 1);
  assert.equal(input.pressed, 0);
  assert.equal(f.win.document.querySelector('input[type=password]').value, 'correct horse');
});

test('secretFill reports submitted only when the form actually submits', async context => {
  const input = typingInput();
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  let submits = 0;
  f.win.document.querySelector('form').addEventListener('submit', () => { submits++; });
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 's3cret', submit: true });
  assert.deepEqual(result.submit, { ok: true, method: 'requestSubmit' });
  assert.equal(result.submitted, true);
  assert.equal(submits, 1);
  assert.equal(input.pressed, 0);
});

test('secretFill does not report submitted when the field is not inside a form', async context => {
  const input = typingInput();
  const f = fixture(context, '<input type="password" name="pw">', undefined, { input });
  input.win = f.win;
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 's3cret', submit: true });
  assert.equal(result.filled, true);
  assert.equal(result.submitted, false);
  assert.equal(result.submit.code, 'SUBMIT_UNCONFIRMED');
  assert.match(result.submit.reason, /not inside a submittable form/);
});

test('secretFill falls back to a real pointer press when requestSubmit is unavailable', async context => {
  const input = typingInput();
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  const form = f.win.document.querySelector('form');
  const requestSubmit = form.requestSubmit;
  delete f.win.HTMLFormElement.prototype.requestSubmit;
  context.after(() => { f.win.HTMLFormElement.prototype.requestSubmit = requestSubmit; });
  let submits = 0;
  form.addEventListener('submit', () => { submits++; });
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 's3cret', submit: true });
  const presses = input.dispatched.filter(call => call.method === 'Input.dispatchMouseEvent');
  assert.deepEqual(presses.map(call => call.args.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  // The fake pointer does not move focus, so the button never fires: the fill still reports
  // the truth instead of claiming the form submitted.
  assert.equal(result.submitted, false);
  assert.equal(result.submit.code, 'SUBMIT_UNCONFIRMED');
  assert.match(result.submit.reason, /no submit event after pressing the submit button/);
  assert.equal(submits, 0);
});

test('secretFill confirms a submission that only the button press triggers', async context => {
  // requestSubmit is unavailable and the button's own default action is what submits. The press
  // has to be confirmed by a submit event that came after it, not by an earlier one.
  const input = typingInput();
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  const form = f.win.document.querySelector('form');
  const button = f.win.document.querySelector('button[type=submit]');
  const requestSubmit = f.win.HTMLFormElement.prototype.requestSubmit;
  delete f.win.HTMLFormElement.prototype.requestSubmit;
  input.dispatch = async (method, args) => {
    input.dispatched.push({ method, args });
    // What the browser's default action does on a mouse release over the button.
    if (method === 'Input.dispatchMouseEvent' && args.type === 'mouseReleased') button.click();
    return {};
  };
  let submits = 0;
  form.addEventListener('submit', () => { submits++; });
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 's3cret', submit: true });
  f.win.HTMLFormElement.prototype.requestSubmit = requestSubmit;
  assert.equal(result.filled, true);
  assert.deepEqual(result.submit, { ok: true, method: 'click' });
  assert.equal(result.submitted, true);
  assert.equal(submits, 1);
  assert.equal(input.dispatched.filter(call => call.method === 'Input.dispatchMouseEvent').length, 3);
});

test('secretFill recovers a login form whose per-key events stall', async context => {
  // Chrome's password manager and autofill sit between the trusted key event and the editor
  // of a login form; when those events stall or land nowhere, one editing command still
  // commits the value. The fill has to use that instead of failing on the first keystroke.
  const input = typingInput({
    onType() {
      const error = new Error('keyDown stalled; the tab is not processing input');
      error.code = 'COMMAND_TIMEOUT';
      throw error;
    }
  });
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 'correct horse' });
  assert.equal(result.filled, true);
  assert.deepEqual(input.dispatched, [{ method: 'Input.insertText', args: { text: 'correct horse' } }]);
  assert.equal(f.win.document.querySelector('input[type=password]').value, 'correct horse');
});

test('secretFill recovers a login form whose keystrokes are dropped', async context => {
  // The trusted key events are accepted by the renderer but the autofilled login form drops
  // them, so typing reports characters the field does not have. The read-back must catch that
  // and one editing command must commit the value, instead of failing on a live field.
  const input = typingInput({
    onType(value, opts) { input.typed.push({ value, opts }); return [...value].length; }
  });
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  const ref = password(await f.page.snapshot(f.identity()));
  const result = await f.page.secretFill(f.identity(), { ref, value: 'correct horse' });
  assert.equal(result.filled, true);
  assert.deepEqual(input.dispatched, [{ method: 'Input.insertText', args: { text: 'correct horse' } }]);
  assert.equal(f.win.document.querySelector('input[type=password]').value, 'correct horse');
});

test('secretFill reports the detach code instead of a generic failure', async context => {
  const input = typingInput({
    onType() { throw new Error('Debugger is not attached to the tab with id: 42'); },
    onDispatch() { throw new Error('Debugger is not attached to the tab with id: 42'); }
  });
  const f = fixture(context, loginForm, undefined, { input });
  input.win = f.win;
  const ref = password(await f.page.snapshot(f.identity()));
  await assert.rejects(
    f.page.secretFill(f.identity(), { ref, value: 'correct horse' }),
    error => error.code === 'DEBUGGER_DETACHED' && /not attached to the tab with id: 42/.test(error.message)
  );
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
    // Both input paths claim success; the page keeps nothing either way.
    async type(value) { return value.length; },
    async dispatch() { return {}; }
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
