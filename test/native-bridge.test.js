import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeBridge } from '../src/native-bridge.js';
import { protocolVersion } from '../src/config.js';

test('hello enables calls, results resolve, and disconnect reports outcome unknown', async () => {
  const sent = [], events = [];
  const bridge = new NativeBridge(event => events.push(event), { send: message => sent.push(message), timeoutMs: 1000 });
  assert.equal(bridge.ws, null);
  assert.throws(() => bridge.call('session', 'read'), /offline/i);

  bridge.handle({ type: 'hello', version: '1.2.3', protocol: protocolVersion, sessions: [{ id: 'one' }] });
  assert.deepEqual(sent[0], { type: 'ready', protocol: protocolVersion });
  assert.deepEqual(bridge.info, { version: '1.2.3', protocol: protocolVersion });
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
  bridge.handle({ type: 'hello', version: '8.4.2', protocol: 1, sessions: [] });
  assert.equal(bridge.ws, null);
  assert.equal(bridge.error.code, 'VERSION_MISMATCH');
  assert.equal(sent[0].type, 'incompatible');
  bridge.handle({ type: 'hello', version: '8.4.2', protocol: protocolVersion, sessions: [] });
  assert.ok(bridge.ws);
  assert.equal(bridge.info.version, '8.4.2');
  bridge.close();
});

test('a second hello does not replace a live extension', () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message) });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });
  assert.equal(sent.filter(message => message.type === 'ready').length, 1);
  assert.equal(bridge.error.code, 'EXTENSION_UNAUTHORIZED');
});

test('an aborted call rejects as outcome unknown and drops its pending entry', async () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message), timeoutMs: 5000 });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });
  const controller = new AbortController();
  const pending = bridge.call('session', 'read', {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, error => error.code === 'OUTCOME_UNKNOWN');
  assert.equal(bridge.pending.size, 0);
  const command = sent.find(message => message.type === 'command');
  // A late result must not resurrect or crash the dropped call.
  bridge.handle({ type: 'result', id: command.id, value: { title: 'late' } });
});

test('an extension error is redacted before the 300-character cut', async () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message), timeoutMs: 5000 });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });
  const rejectWith = async message => {
    const pending = bridge.call('session', 'read', {});
    const command = sent.filter(item => item.type === 'command').at(-1);
    bridge.handle({ type: 'result', id: command.id, error: message, code: 'ACTION_FAILED' });
    return pending.then(() => { throw new Error('expected a rejection'); }, error => error.message);
  };

  // The token starts 290 characters in, so a slice-then-redact cut leaves `Bearer AB`.
  // Characters absent from 'Bearer' and the placeholder keep a per-character check meaningful.
  const token = 'ZQXJKWVP';
  const late = await rejectWith(`${'x'.repeat(290)} Bearer ${token}`);
  assert.equal(late.length, 300);
  for (const character of token) assert.equal(late.includes(character), false, `leaked ${character}`);
  assert.match(late, /Bearer re/);

  // The same across the boundary. At 270/280 the whole placeholder fits; at 290 the cut lands
  // inside the placeholder (safe — it carries no part of the token); at 295 the cut also
  // reaches into `Bearer`, so only the token-absence assertion applies there.
  for (const pad of [270, 280, 290, 295]) {
    const message = await rejectWith(`${'x'.repeat(pad)} Bearer ${token}`);
    assert.ok(message.length <= 300, `pad ${pad} never exceeds the 300-character cap`);
    for (const character of token) assert.equal(message.includes(character), false, `pad ${pad} leaked ${character}`);
    if (pad <= 280) assert.match(message, /Bearer redacted/);
    if (pad === 290) assert.match(message, /Bearer re$/);
    if (pad === 295) assert.match(message, /Bear$/);
  }

  // Ordinary long text is still cut to 300 with a readable prefix.
  const plain = await rejectWith('y'.repeat(400));
  assert.equal(plain.length, 300);
  assert.equal(plain, 'y'.repeat(300));
});

test('the dispatched fact crosses the wire and is never invented', async () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message), timeoutMs: 5000 });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });

  for (const [wire, expected] of [[false, false], [true, true], [undefined, undefined]]) {
    const pending = bridge.call('session', 'click', { ref: 'e1' });
    const command = sent.filter(message => message.type === 'command').at(-1);
    bridge.handle({ type: 'result', id: command.id, error: 'failed', code: 'STALE_REF', dispatched: wire });
    await assert.rejects(pending, error => {
      assert.equal(error.code, 'STALE_REF');
      assert.equal(error.dispatched, expected);
      return true;
    });
  }
});

test('a retry deadline shortens the native channel wait to the action budget', async () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message), timeoutMs: 5000 });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });
  const started = Date.now();
  const pending = bridge.call('session', 'click', { ref: 'e1' }, { deadline: started + 30 });
  await assert.rejects(pending, error => error.code === 'OUTCOME_UNKNOWN');
  assert.ok(Date.now() - started < 1000, 'the call must not wait the full 5s timeout');
  assert.equal(bridge.pending.size, 0);
});

test('a failed channel write is provably undispatched and leaves no pending entry', async () => {
  let failWrite = false;
  const bridge = new NativeBridge(() => {}, {
    timeoutMs: 5000,
    send: () => { if (failWrite) throw new Error('socket closed'); }
  });
  bridge.handle({ type: 'hello', protocol: protocolVersion, sessions: [] });
  failWrite = true;
  await assert.rejects(bridge.call('session', 'click', { ref: 'e1' }), error => {
    assert.equal(error.dispatched, false);
    assert.equal(error.code, 'EXTENSION_OFFLINE');
    return true;
  });
  assert.equal(bridge.pending.size, 0);
});
