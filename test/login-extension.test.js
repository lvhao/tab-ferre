import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage, loginFormsFromProfiles } from '../extension/native-page.js';
import { cdpFixture } from './cdp-fixture.js';

function fixture(context, html, origin = 'https://fixture.test') {
  const dom = new JSDOM(`<title>Fixture</title><main>${html}</main>`, { url: origin, runScripts: 'outside-only' });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window), state = { document: 'document-1' };
  const verify = async identity => {
    if (identity.document !== state.document) throw new Error('Document changed; take a fresh snapshot');
  };
  return {
    win: dom.window, cdp, state,
    page: new NativePage(cdp.send, verify, dom.window.location.origin),
    identity: () => ({ document: state.document })
  };
}

test('AC-C1: a standard form returns usable username, password and submit refs', async context => {
  const f = fixture(context, `
    <form method="post" action="/session">
      <input autocomplete="username" name="email" type="email" value="person@example.test">
      <input autocomplete="current-password" name="password" type="password" value="hunter2">
      <button type="submit">Sign in</button>
    </form>`);
  const result = await f.page.login(f.identity());
  assert.equal(result.forms.length, 1);
  const [form] = result.forms;
  assert.equal(form.origin, 'https://fixture.test');
  assert.equal(form.method, 'post');
  assert.equal(form.iframe, false);
  assert.equal(typeof form.passwordRef, 'string');
  assert.equal(typeof form.usernameRef, 'string');
  assert.equal(typeof form.submitRef, 'string');
  assert.ok(form.confidence >= 0.9);
  assert.deepEqual(result.challenge, { tier: 0, kinds: [] });
  assert.ok(!JSON.stringify(result).includes('person@example.test'));
  assert.ok(!JSON.stringify(result).includes('hunter2'));

  const ids = new Map(result.nodes.map(node => [node.ref, node]));
  assert.equal(ids.get(form.passwordRef).role, 'textbox');
  assert.equal(ids.get(form.submitRef).role, 'button');
});

test('AC-C2: a password-only form reports usernameRef null', async context => {
  const f = fixture(context, '<form><input type="password" name="pw"><button>Continue</button></form>');
  const [form] = (await f.page.login(f.identity())).forms;
  assert.equal(form.usernameRef, null);
  assert.equal(typeof form.passwordRef, 'string');
});

test('AC-C3: no visible password field returns LOGIN_FORM_NOT_FOUND', async context => {
  const f = fixture(context, '<form><input type="email" name="email"><button>Next</button></form>');
  await assert.rejects(f.page.login(f.identity()), error => error.code === 'LOGIN_FORM_NOT_FOUND');
});

test('AC-C3: hidden, disabled and readonly password fields are ignored', async context => {
  const f = fixture(context, `
    <form style="display:none"><input type="password" name="hidden"><button>Sign in</button></form>
    <form><input type="password" name="disabled" disabled><button>Sign in</button></form>
    <form><input type="password" name="readonly" readonly><button>Sign in</button></form>`);
  await assert.rejects(f.page.login(f.identity()), error => error.code === 'LOGIN_FORM_NOT_FOUND');
});

test('AC-C4: two close-confidence forms return LOGIN_FORM_AMBIGUOUS without refs', async context => {
  const form = '<form><input type="email" name="email"><input type="password" name="pw"><button>Sign in</button></form>';
  const f = fixture(context, form + form);
  await assert.rejects(f.page.login(f.identity()), error => {
    assert.equal(error.code, 'LOGIN_FORM_AMBIGUOUS');
    assert.ok(!/fixture:/.test(error.message));
    return true;
  });
});

test('AC-C4: a clearly stronger form wins instead of failing', async context => {
  const f = fixture(context, `
    <form><input type="password" name="bare"></form>
    <form><input autocomplete="username" type="email" name="email">
      <input autocomplete="current-password" type="password" name="pw"><button>Log in</button></form>`);
  const result = await f.page.login(f.identity());
  assert.equal(result.forms.length, 2);
  assert.ok(result.forms[0].confidence - result.forms[1].confidence >= 0.1);
  assert.ok(result.forms.every((form, index) => index === 0 || form.confidence <= result.forms[index - 1].confidence));
});

test('a cross-origin iframe login form is marked iframe and is not fillable', async context => {
  const f = fixture(context, '<iframe title="Login"></iframe>');
  const frameEl = f.win.document.querySelector('iframe');
  const child = new JSDOM('<input type="password" name="pw"><button>Sign in</button>', {
    url: 'https://accounts.other.test/login', runScripts: 'outside-only'
  });
  context.after(() => child.window.close());
  f.cdp.tree = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Top' }, ignored: false,
      frameId: 'frame-1', childIds: ['frame-node'] },
    { nodeId: 'frame-node', role: { value: 'Iframe' }, name: { value: 'Login' }, ignored: false,
      backendDOMNodeId: f.cdp.backend(frameEl) }
  ];
  f.cdp.addFrame({
    id: 'frame-2', parentId: 'frame-1', url: 'https://accounts.other.test/login',
    owner: frameEl, document: child.window.document
  });
  const result = await f.page.login(f.identity());
  assert.equal(result.forms.length, 1);
  assert.equal(result.forms[0].iframe, true);
  assert.equal(result.forms[0].origin, 'https://accounts.other.test');
});

test('login never writes to the page', async context => {
  const f = fixture(context, '<form><input type="email" name="email"><input type="password" name="pw"><button>Sign in</button></form>');
  const form = f.win.document.querySelector('form');
  let mutations = 0;
  const observer = new f.win.MutationObserver(records => { mutations += records.length; });
  observer.observe(form, { subtree: true, attributes: true, childList: true, characterData: true });
  await f.page.login(f.identity());
  await new Promise(resolve => setTimeout(resolve, 0));
  observer.disconnect();
  assert.equal(mutations, 0);
  assert.equal(f.win.document.querySelector('input[name=email]').value, '');
  assert.equal(f.win.document.querySelector('input[name=pw]').value, '');
});

test('AC-C5: a still-visible password field with an alert is failed', async context => {
  const f = fixture(context, '<form><input type="password" name="pw"></form>');
  const first = await f.page.loginState(f.identity());
  f.win.document.body.insertAdjacentHTML('beforeend', '<div role="alert">Incorrect password</div>');
  const state = await f.page.loginState(f.identity(), { baseline: first.baseline });
  assert.equal(state.passwordPresent, true);
  assert.equal(state.errorSignal, true);
});

test('B1: hidden failure text does not trigger failed', async context => {
  const f = fixture(context, `
    <form><input type="password" name="pw"></form>
    <div style="display:none">Incorrect password</div>`);
  const state = await f.page.loginState(f.identity());
  assert.equal(state.passwordPresent, true);
  assert.equal(state.errorSignal, false);
});

test('AC-C6: password gone without a URL change is success when the form goes away', async context => {
  const f = fixture(context, '<form><input type="password" name="pw"></form>');
  const first = await f.page.loginState(f.identity());
  f.win.document.querySelector('form').remove();
  const state = await f.page.loginState(f.identity(), { baseline: first.baseline });
  assert.equal(state.passwordPresent, false);
  assert.equal(state.formGone, true);
  assert.equal(state.urlChanged, false);
});

test('AC-C6: a URL change alone is not success while the password field remains', async context => {
  const f = fixture(context, '<form><input type="password" name="pw"></form>');
  const first = await f.page.loginState(f.identity());
  f.win.history.pushState({}, '', '/welcome');
  const state = await f.page.loginState(f.identity(), { baseline: first.baseline });
  assert.equal(state.urlChanged, true);
  assert.equal(state.passwordPresent, true);
  assert.equal(state.formGone, false);
});

test('B1: hidden captcha markers do not hide a visible login form', async context => {
  const f = fixture(context, `
    <form><input autocomplete="username" name="email" type="email">
      <input type="password" name="pw"><button>Sign in</button></form>
    <div class="captcha" style="display:none">请完成安全验证</div>
    <div class="geetest" hidden>slider</div>
    <iframe src="https://captcha.example/widget" style="display:none"></iframe>`);
  const result = await f.page.login(f.identity());
  assert.equal(result.forms.length, 1);
  assert.deepEqual(result.challenge, { tier: 0, kinds: [] });
  const state = await f.page.loginState(f.identity(), { baseline: {
    url: result.url, frame: 'frame-1', formIndex: 0, hasForm: true, hadPassword: true
  } });
  assert.equal(state.challenge.tier, 0);
});

test('B1: a page with only hidden captcha markers is not a challenge page', async context => {
  const f = fixture(context, `
    <div class="captcha" style="display:none">captcha</div>
    <iframe src="https://captcha.example/widget" hidden></iframe>`);
  await assert.rejects(f.page.login(f.identity()), error => error.code === 'LOGIN_FORM_NOT_FOUND');
});

test('N1: autocomplete=username outranks an earlier email input', async context => {
  const forms = loginFormsFromProfiles([
    { frame: 'frame-1', formIndex: 0, visible: true, enabled: true, readonly: false,
      tag: 'input', type: 'email', autocomplete: '', name: '', placeholder: '', text: '',
      submitLike: false, order: 0, ref: 'email', origin: 'https://fixture.test', method: 'post' },
    { frame: 'frame-1', formIndex: 0, visible: true, enabled: true, readonly: false,
      tag: 'input', type: 'text', autocomplete: 'username webauthn', name: '', placeholder: '', text: '',
      submitLike: false, order: 1, ref: 'user', origin: 'https://fixture.test', method: 'post' },
    { frame: 'frame-1', formIndex: 0, visible: true, enabled: true, readonly: false,
      tag: 'input', type: 'password', autocomplete: 'current-password', name: '', placeholder: '', text: '',
      submitLike: false, order: 2, ref: 'pw', origin: 'https://fixture.test', method: 'post' }
  ]);
  assert.equal(forms.length, 1);
  assert.equal(forms[0].usernameRef, 'user');
});

test('AC-C7: a captcha page reports a challenge instead of forms', async context => {
  const f = fixture(context, '<form><input type="password" name="pw"></form><div class="captcha">Verify</div>');
  const result = await f.page.login(f.identity());
  assert.equal(result.forms.length, 0);
  assert.ok(result.challenge.tier >= 2);
  assert.ok(result.challenge.kinds.includes('captcha'));
});

test('loginState reports challenge before any other signal', async context => {
  const f = fixture(context, '<form><input type="password" name="pw"></form>');
  const first = await f.page.loginState(f.identity());
  f.win.document.body.insertAdjacentHTML('beforeend', '<div class="geetest">slide</div>');
  const state = await f.page.loginState(f.identity(), { baseline: first.baseline });
  assert.ok(state.challenge.tier >= 2);
  assert.ok(state.challenge.kinds.includes('slider'));
});
