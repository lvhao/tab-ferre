import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';

const home = mkdtempSync(join(tmpdir(), 'tab-ferre-native-host-'));
process.env.TAB_FERRE_HOME = home;
const { nativeHost } = await import('../src/host.js');
const { createFrameDecoder, encodeFrame } = await import('../src/framing.js');

function request(socketPath, message) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const decode = createFrameDecoder(resolve);
    socket.on('connect', () => socket.write(encodeFrame(message)));
    socket.on('data', decode);
    socket.on('error', reject);
  });
}

const owner = 'o'.repeat(43);
const socketPathFor = label => process.platform === 'win32'
  ? `\\\\.\\pipe\\tab-ferre-test-${process.pid}-${label}`
  : join(home, 'host.sock');

test('native host bridges Chrome messages and serves CLI requests over a user socket', async () => {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const socketPath = socketPathFor('bridge');
  const frames = [];
  stdout.on('data', createFrameDecoder(message => frames.push(message)));
  const host = await nativeHost({
    stdin, stdout, socketPath, origin: `chrome-extension://${'a'.repeat(32)}/`,
    handleSignals: false, exit: () => {}
  });
  assert.equal(host.listening, true);
  try {
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', sessions: [] }));
    await wait(20);
    assert.equal(frames[0].type, 'ready');

    const status = await request(socketPath, { id: 's1', action: 'status', owner });
    assert.equal(status.value.extension, true);
    assert.equal(status.value.transport, 'native');
    assert.equal(status.value.extensionVersion, '0.1.0');

    const list = await request(socketPath, { id: 's2', action: 'list', owner });
    assert.deepEqual(list.value, []);

    const forbidden = await request(socketPath, { id: 's3', action: 'list', owner: 'short' });
    assert.equal(forbidden.code, 'FORBIDDEN');
  } finally {
    host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a second host exits instead of stealing a live socket', async () => {
  const socketPath = socketPathFor('second');
  const first = await nativeHost({
    stdin: new PassThrough(), stdout: new PassThrough(), socketPath,
    handleSignals: false, exit: () => {}
  });
  assert.equal(first.listening, true);
  const second = await nativeHost({
    stdin: new PassThrough(), stdout: new PassThrough(), socketPath,
    handleSignals: false, exit: () => {}
  });
  assert.equal(second.listening, false);
  // The second host must not remove the first host's socket on its way out.
  const status = await request(socketPath, { id: 's4', action: 'status', owner });
  assert.equal(status.value.online, true);
  first.stop();
  rmSync(home, { recursive: true, force: true });
});

test('maintenance reserves an idle host, blocks commands and checks reservation ownership', async () => {
  const socketPath = socketPathFor('maintenance');
  const stdin = new PassThrough(), stdout = new PassThrough(), frames = [];
  stdout.on('data', createFrameDecoder(message => frames.push(message)));
  const host = await nativeHost({ stdin, stdout, socketPath, handleSignals: false, exit: () => {} });
  try {
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', sessions: [] }));
    const begin = await request(socketPath, { action: 'maintenance', owner, args: { operation: 'begin' } });
    assert.ok(begin.value.token);
    const blocked = await request(socketPath, { action: 'open', owner, args: { url: 'https://example.org' } });
    assert.equal(blocked.code, 'UPDATE_BUSY');
    const forbidden = await request(socketPath, {
      action: 'maintenance', owner: 'x'.repeat(43), args: { operation: 'abort', token: begin.value.token }
    });
    assert.equal(forbidden.code, 'FORBIDDEN');
    await request(socketPath, { action: 'maintenance', owner, args: { operation: 'abort', token: begin.value.token } });

    const opening = request(socketPath, { action: 'open', owner, args: { url: 'https://example.org' } });
    await wait(10);
    const busy = await request(socketPath, { action: 'maintenance', owner, args: { operation: 'begin' } });
    assert.equal(busy.code, 'UPDATE_BUSY');
    const command = frames.find(item => item.type === 'command' && item.action === 'open');
    stdin.write(encodeFrame({ type: 'result', id: command.id, value: { mode: 'agent' } }));
    const opened = await opening;
    host.workspace.bridgeEvent({ type: 'event', session: opened.value.id, mode: 'human' });
    const humanBusy = await request(socketPath, { action: 'maintenance', owner, args: { operation: 'begin' } });
    assert.equal(humanBusy.code, 'UPDATE_BUSY');
    host.workspace.bridgeEvent({ type: 'event', session: opened.value.id, mode: 'closed' });
    const idle = await request(socketPath, { action: 'maintenance', owner, args: { operation: 'begin' } });
    assert.ok(idle.value.token);
  } finally {
    host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a safety cooldown reaches CLI clients with structured details', async () => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const until = Date.now() + 60 * 60 * 1000;
  writeFileSync(join(home, 'safety.json'), JSON.stringify({
    version: 1, cooldownUntil: until, host: 'www.xiaohongshu.com', reason: 'challenge',
    at: new Date().toISOString()
  }));
  const socketPath = socketPathFor('safety');
  const stdin = new PassThrough(), stdout = new PassThrough(), frames = [];
  stdout.on('data', createFrameDecoder(message => frames.push(message)));
  const host = await nativeHost({ stdin, stdout, socketPath, handleSignals: false, exit: () => {} });
  try {
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', sessions: [] }));
    await wait(20);
    const reply = await request(socketPath, {
      action: 'open', owner, args: { url: 'https://www.xiaohongshu.com/explore', name: '冷却' }
    });
    assert.equal(reply.code, 'COOLDOWN');
    assert.equal(reply.status, 429);
    assert.equal(reply.details.reason, 'challenge');
    assert.equal(reply.details.cooldownUntil, new Date(until).toISOString());
    assert.ok(reply.details.remainingMs > 0 && reply.details.remainingMs <= 60 * 60 * 1000);
  } finally {
    host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
