import test from 'node:test';
import assert from 'node:assert/strict';
import { connectExtension, frameResult } from '../extension/connection.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const listener = () => {
  const callbacks = [];
  return { addListener: callback => callbacks.push(callback), fire: (...args) => callbacks.map(callback => callback(...args)) };
};
function fakeTimers() {
  let next = 0;
  const pending = new Map();
  return {
    delays: () => [...pending.values()].map(timer => timer.delay),
    setTimeout(fn, delay) { const id = ++next; pending.set(id, { fn, delay }); return id; },
    clearTimeout(id) { pending.delete(id); },
    setInterval() { return ++next; },
    clearInterval() {},
    fire() {
      const [id, timer] = [...pending.entries()][0];
      pending.delete(id);
      timer.fn();
      return timer.delay;
    }
  };
}
const chrome = () => {
  const local = {}, session = {};
  const storage = bag => ({
    setAccessLevel: async () => {},
    get: async () => structuredClone(bag),
    set: async value => Object.assign(bag, structuredClone(value))
  });
  return {
    runtime: { id: 'test-extension', getURL: path => `chrome-extension://test-extension/${path}`, onMessage: listener() },
    storage: { local: storage(local), session: storage(session) },
    tabs: { onUpdated: listener(), onRemoved: listener(), get: async () => { throw new Error('Missing tab'); } },
    debugger: { onDetach: listener(), onEvent: listener() },
    permissions: { onRemoved: listener() },
    alarms: { onAlarm: listener(), create: async () => {} }
  };
};
class FakeSocket {
  static created = [];
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeSocket.created.push(this); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000, reason: '' }); }
  deliver(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
const refused = async socket => { socket.onerror?.({}); socket.onclose?.({ code: 1006, reason: '' }); await flush(); };
const ticket = { port: 17373, code: 'pairing-code', until: Date.now() + 60_000 };

test('an oversized result becomes a typed error instead of a dropped bridge', () => {
  assert.deepEqual(JSON.parse(frameResult('small', { ok: true })),
    { type: 'result', id: 'small', value: { ok: true } });
  const large = JSON.parse(frameResult('large', { data: 'x'.repeat(4_000_000) }));
  assert.equal(large.type, 'result');
  assert.equal(large.id, 'large');
  assert.equal(large.code, 'RESULT_TOO_LARGE');
  assert.match(large.error, /too large/i);
});

test('a refused daemon backs off to a 30s cap with one pending retry', async () => {
  FakeSocket.created = [];
  const timers = fakeTimers();
  const host = chrome();
  connectExtension(host, {
    WebSocket: FakeSocket, timers, fetch: async () => ({ ok: true, json: async () => ticket })
  });
  await flush();
  assert.equal(FakeSocket.created.length, 1);
  await refused(FakeSocket.created[0]);
  const delays = [];
  for (let step = 0; step < 5; step++) {
    assert.equal(timers.delays().length, 1, 'exactly one retry may be pending');
    delays.push(timers.fire());
    await flush();
    await refused(FakeSocket.created.at(-1));
  }
  assert.deepEqual(delays, [2000, 5000, 10000, 30000, 30000]);
});

test('the alarm reuses the pending retry instead of starting a second loop', async () => {
  FakeSocket.created = [];
  const timers = fakeTimers();
  const host = chrome();
  connectExtension(host, {
    WebSocket: FakeSocket, timers, fetch: async () => ({ ok: true, json: async () => ticket })
  });
  await flush();
  await refused(FakeSocket.created[0]);
  assert.deepEqual(timers.delays(), [2000]);
  host.alarms.onAlarm.fire({ name: 'connect' });
  await flush();
  await refused(FakeSocket.created.at(-1));
  assert.deepEqual(timers.delays(), [5000]);
});

test('a ready connection resets the backoff', async () => {
  FakeSocket.created = [];
  const timers = fakeTimers();
  const host = chrome();
  connectExtension(host, {
    WebSocket: FakeSocket, timers, fetch: async () => ({ ok: true, json: async () => ticket })
  });
  await flush();
  await refused(FakeSocket.created[0]);
  assert.deepEqual(timers.delays(), [2000]);
  timers.fire();
  await flush();
  const enrolling = FakeSocket.created.at(-1);
  enrolling.readyState = 1;
  enrolling.onopen();
  enrolling.deliver({ type: 'paired', key: 'paired-key' });
  await flush();
  await flush();
  const connection = FakeSocket.created.at(-1);
  assert.notEqual(connection, enrolling, 'the enrolled extension opens the main socket');
  connection.readyState = 1;
  connection.onopen();
  connection.deliver({ type: 'ready' });
  await flush();
  connection.onclose?.({ code: 1006, reason: '' });
  await flush();
  assert.deepEqual(timers.delays(), [2000]);
});
