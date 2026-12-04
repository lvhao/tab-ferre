import assert from 'node:assert/strict';
import test from 'node:test';
import { connectExtension } from '../extension/connection.js';
import { protocolVersion } from '../src/config.js';
import { i18n } from './i18n-fixture.js';

const delay = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const listener = () => {
  const callbacks = [];
  return {
    addListener: callback => callbacks.push(callback),
    removeListener: callback => {
      const index = callbacks.indexOf(callback);
      if (index >= 0) callbacks.splice(index, 1);
    },
    fire: (...args) => callbacks.map(callback => callback(...args))
  };
};

function fixture() {
  const local = {}, session = {};
  const storage = bag => ({
    setAccessLevel: async () => {},
    get: async () => structuredClone(bag),
    set: async value => Object.assign(bag, structuredClone(value))
  });
  const port = {
    sent: [], disconnected: false,
    onMessage: listener(), onDisconnect: listener(),
    postMessage(value) { this.sent.push(value); },
    disconnect() { this.disconnected = true; this.onDisconnect.fire(); }
  };
  const runtime = {
    id: 'test-extension',
    getURL: path => `chrome-extension://test-extension/${path}`,
    getManifest: () => ({ version: '0.1.0' }),
    onMessage: listener(),
    connectNative: () => port
  };
  const chrome = {
    runtime, i18n: i18n('zh_CN'),
    storage: { local: storage(local), session: storage(session) },
    tabs: {
      onUpdated: listener(), onRemoved: listener(),
      get: async () => { throw new Error('Missing tab'); },
      query: async () => []
    },
    debugger: { onDetach: listener(), onEvent: listener() },
    permissions: { onRemoved: listener() },
    alarms: { onAlarm: listener(), create: async () => {} }
  };
  return { chrome, port };
}

const status = chrome => new Promise(resolve => {
  chrome.runtime.onMessage.fire(
    { type: 'status' },
    { id: chrome.runtime.id, url: chrome.runtime.getURL('options.html') },
    resolve
  );
});

test('native transport sends hello and becomes connected on ready', async () => {
  const { chrome, port } = fixture();
  const connection = connectExtension(chrome);
  await delay(10);
  assert.equal(port.sent[0].type, 'hello');
  assert.equal(port.sent[0].version, '0.1.0');
  assert.equal(port.sent[0].protocol, protocolVersion);
  port.onMessage.fire({ type: 'ready', protocol: protocolVersion });
  await delay(0);
  assert.deepEqual(await status(chrome), { connected: true, hint: '已连接本机服务' });
  await connection.close();
});

test('a missing host manifest keeps retrying and tells the user how to install it', async () => {
  const { chrome, port } = fixture();
  const connection = connectExtension(chrome);
  await delay(10);
  chrome.runtime.lastError = { message: 'Specified native messaging host not found.' };
  port.onDisconnect.fire();
  assert.deepEqual(await status(chrome), {
    connected: false,
    hint: 'native host 未安装或未授权；运行 npx tab-ferre setup 并重新加载扩展。'
  });
  await connection.close();
});

test('a throwing connectNative keeps the extension alive and retries later', async () => {
  const { chrome } = fixture();
  chrome.runtime.connectNative = () => { throw new Error('native messaging unavailable'); };
  const connection = connectExtension(chrome);
  await delay(0);
  const state = await status(chrome);
  assert.equal(state.connected, false);
  assert.match(state.hint, /native messaging unavailable/);
  await connection.close();
});

test('incompatible native protocols stay offline with an agent repair instruction', async () => {
  const { chrome, port } = fixture();
  const connection = connectExtension(chrome);
  await delay(10);
  assert.equal(port.sent[0].protocol, protocolVersion);
  port.onMessage.fire({ type: 'incompatible', protocol: 1, received: protocolVersion });
  const state = await status(chrome);
  assert.equal(state.connected, false);
  assert.match(state.hint, /不兼容.*Agent/);
  await connection.close();
});

test('a ready frame at another protocol is refused, not treated as connected', async () => {
  const { chrome, port } = fixture();
  const connection = connectExtension(chrome);
  await delay(10);
  // An old host's ready carries no protocol (legacy 1) and must not connect a protocol-2 extension.
  port.onMessage.fire({ type: 'ready' });
  assert.equal((await status(chrome)).connected, false);
  port.onMessage.fire({ type: 'ready', protocol: 1 });
  assert.equal((await status(chrome)).connected, false);
  port.onMessage.fire({ type: 'ready', protocol: protocolVersion });
  assert.equal((await status(chrome)).connected, true);
  await connection.close();
});

test('a refused protocol does not busy-poll: no new hello, no new timer, until reload', async () => {
  const { chrome, port } = fixture();
  const timers = { made: 0, cleared: 0 };
  const real = globalThis;
  const connection = connectExtension(chrome, {
    timers: {
      setTimeout: (fn, ms) => { timers.made++; return real.setTimeout(fn, ms); },
      clearTimeout: id => { timers.cleared++; real.clearTimeout(id); },
      setInterval: (fn, ms) => { timers.made++; return real.setInterval(fn, ms); },
      clearInterval: id => { timers.cleared++; real.clearInterval(id); }
    }
  });
  await delay(10);
  const hellosBefore = port.sent.filter(item => item.type === 'hello').length;
  assert.equal(hellosBefore, 1);
  port.onMessage.fire({ type: 'incompatible', protocol: 1, received: protocolVersion });
  const timersAfterRefusal = timers.made;
  await delay(60);
  // No reconnect was scheduled and no second hello was sent; the port is still open.
  assert.equal(port.sent.filter(item => item.type === 'hello').length, hellosBefore);
  assert.equal(timers.made, timersAfterRefusal);
  assert.equal(port.disconnected, false);
  assert.equal((await status(chrome)).connected, false);
  await connection.close();
});
