import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeBridge } from '../src/native-bridge.js';

test('hello enables calls, results resolve, and disconnect reports outcome unknown', async () => {
  const sent = [], events = [];
  const bridge = new NativeBridge(event => events.push(event), { send: message => sent.push(message), timeoutMs: 1000 });
  assert.equal(bridge.ws, null);
  assert.throws(() => bridge.call('session', 'read'), /offline/i);

  bridge.handle({ type: 'hello', version: '1.2.3', sessions: [{ id: 'one' }] });
  assert.deepEqual(sent[0], { type: 'ready', protocol: 1 });
  assert.deepEqual(bridge.info, { version: '1.2.3', protocol: 1 });
  assert.equal(bridge.ws !== null, true);
  assert.equal(events[0].type, 'inventory');

  const pending = bridge.call('session', 'read', {});
  const command = sent.find(message => message.type === 'command');
  assert.equal(command.action, 'read');
  bridge.handle({ type: 'result', id: command.id, value: { title: 'ok' } });
  assert.deepEqual(await pending, { title: 'ok' });

  const interrupted = bridge.call('session', 'click', { ref: 'e1' });
  bridge.disconnect();
  await assert.rejects(interrupted, error => error.code === 'OUTCOME_UNKNOWN');
  assert.equal(bridge.ws, null);
  assert.equal(bridge.error.code, 'EXTENSION_OFFLINE');
});

test('different release versions interoperate while incompatible protocols cannot connect', () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: value => sent.push(value) });
  bridge.handle({ type: 'hello', version: '8.4.2', protocol: 2, sessions: [] });
  assert.equal(bridge.ws, null);
  assert.equal(bridge.error.code, 'VERSION_MISMATCH');
  assert.equal(sent[0].type, 'incompatible');
  bridge.handle({ type: 'hello', version: '8.4.2', protocol: 1, sessions: [] });
  assert.ok(bridge.ws);
  assert.equal(bridge.info.version, '8.4.2');
  bridge.close();
});

test('a second hello does not replace a live extension', () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message) });
  bridge.handle({ type: 'hello', sessions: [] });
  bridge.handle({ type: 'hello', sessions: [] });
  assert.equal(sent.filter(message => message.type === 'ready').length, 1);
  assert.equal(bridge.error.code, 'EXTENSION_UNAUTHORIZED');
});

test('an aborted call rejects as outcome unknown and drops its pending entry', async () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message), timeoutMs: 5000 });
  bridge.handle({ type: 'hello', sessions: [] });
  const controller = new AbortController();
  const pending = bridge.call('session', 'read', {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, error => error.code === 'OUTCOME_UNKNOWN');
  assert.equal(bridge.pending.size, 0);
  const command = sent.find(message => message.type === 'command');
  // A late result must not resurrect or crash the dropped call.
  bridge.handle({ type: 'result', id: command.id, value: { title: 'late' } });
});
