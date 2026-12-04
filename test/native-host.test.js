import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const home = mkdtempSync(join(tmpdir(), 'tab-ferre-native-host-'));
process.env.TAB_FERRE_HOME = home;
const { nativeHost } = await import('../src/host.js');
const { createFrameDecoder, encodeFrame } = await import('../src/framing.js');
const { protocolVersion } = await import('../src/config.js');
// Requests default to the current protocol; mismatch tests pass an explicit `protocol`.
function request(socketPath, message) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const decode = createFrameDecoder(resolve);
    socket.on('connect', () => socket.write(encodeFrame({ protocol: protocolVersion, ...message })));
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
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', protocol: 2, sessions: [] }));
    await wait(20);
    assert.equal(frames[0].type, 'ready');

    const status = await request(socketPath, { id: 's1', action: 'status', owner });
    assert.equal(status.value.extension, true);
    assert.equal(status.value.transport, 'native');
    assert.equal(status.value.extensionVersion, '0.1.0');
    // The host reports its own protocol/version so a refused client can see both sides.
    assert.equal(status.value.hostProtocol, 2);
    assert.equal(status.value.hostVersion, '0.3.0');
    assert.equal(status.value.extensionProtocol, 2);

    const list = await request(socketPath, { id: 's2', action: 'list', owner });
    assert.deepEqual(list.value, []);

    // A full 0.3.0 ↔ 0.3.0 open + read round trip: socket request, native command, native result.
    const opening = request(socketPath, { action: 'open', owner, args: { url: 'https://example.org' } });
    await wait(20);
    const openCommand = frames.find(item => item.type === 'command' && item.action === 'open');
    stdin.write(encodeFrame({ type: 'result', id: openCommand.id, value: { mode: 'agent', windowId: 1 } }));
    const opened = await opening;
    const reading = request(socketPath, { action: 'read', owner, session: opened.value.id });
    await wait(20);
    const readCommand = frames.filter(item => item.type === 'command' && item.action === 'read').at(-1);
    stdin.write(encodeFrame({ type: 'result', id: readCommand.id, value: { title: 'ok' } }));
    assert.deepEqual((await reading).value, { title: 'ok' });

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
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', protocol: 2, sessions: [] }));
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
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', protocol: 2, sessions: [] }));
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

test('a protocol-1 client is refused on every action except status', async () => {
  const socketPath = socketPathFor('gate');
  const stdin = new PassThrough(), stdout = new PassThrough(), frames = [];
  stdout.on('data', createFrameDecoder(message => frames.push(message)));
  const host = await nativeHost({ stdin, stdout, socketPath, handleSignals: false, exit: () => {} });
  try {
    stdin.write(encodeFrame({ type: 'hello', version: '0.3.0', protocol: 2, sessions: [] }));
    await wait(20);
    // status always answers, even across a protocol mismatch.
    const status = await request(socketPath, { id: 'g0', action: 'status', owner, protocol: 1 });
    assert.equal(status.value.hostProtocol, 2);
    assert.equal(status.value.extension, true);
    for (const action of ['maintenance', 'list', 'open']) {
      const reply = await request(socketPath, {
        id: `g-${action}`, action, owner, protocol: 1,
        args: action === 'maintenance' ? { operation: 'begin' } : action === 'open' ? { url: 'https://example.org' } : {}
      });
      assert.equal(reply.code, 'VERSION_MISMATCH', action);
      assert.equal(reply.status, 503, action);
      assert.deepEqual(reply.details, { expected: 2, received: 1 }, action);
    }
    // A missing protocol is a legacy protocol-1 client and is refused the same way.
    const legacy = await request(socketPath, { id: 'g-legacy', action: 'list', owner, protocol: undefined });
    assert.equal(legacy.code, 'VERSION_MISMATCH');
    assert.deepEqual(legacy.details, { expected: 2, received: 1 });
    // A hostile protocol value never echoes as text.
    const hostile = await request(socketPath, { id: 'g-hostile', action: 'list', owner, protocol: '<script>' });
    assert.equal(hostile.code, 'VERSION_MISMATCH');
    assert.deepEqual(hostile.details, { expected: 2, received: null });
    assert.equal(JSON.stringify(hostile).includes('<script>'), false);
    // The gate never dispatched a command to the extension for any refused action.
    assert.equal(frames.some(item => item.type === 'command'), false);
  } finally {
    host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a protocol-1 extension is refused and a second hello cannot hijack the connection', async () => {
  const socketPath = socketPathFor('mismatch');
  const stdin = new PassThrough(), stdout = new PassThrough(), frames = [];
  stdout.on('data', createFrameDecoder(message => frames.push(message)));
  const host = await nativeHost({ stdin, stdout, socketPath, handleSignals: false, exit: () => {} });
  try {
    stdin.write(encodeFrame({ type: 'hello', version: '0.2.0', protocol: 1, sessions: [] }));
    await wait(20);
    const incompatible = frames.find(item => item.type === 'incompatible');
    assert.deepEqual(incompatible, {
      type: 'incompatible', code: 'VERSION_MISMATCH',
      message: 'Extension and host protocols differ; update TabFerre', protocol: 2, received: 1
    });
    assert.equal(frames.some(item => item.type === 'ready'), false);
    const status = await request(socketPath, { id: 'm1', action: 'status', owner });
    assert.equal(status.value.extension, false);
    assert.equal(status.value.extensionError.code, 'VERSION_MISMATCH');
    assert.equal(status.value.extensionError.received, 1);

    // A valid hello after a refusal connects normally (the refusal never set `ws`).
    stdin.write(encodeFrame({ type: 'hello', version: '0.3.0', protocol: 2, sessions: [] }));
    await wait(20);
    assert.equal(frames.filter(item => item.type === 'ready').length, 1);
    // A second hello while connected is refused and does not replace the live connection.
    stdin.write(encodeFrame({ type: 'hello', version: '9.9.9', protocol: 2, sessions: [] }));
    await wait(20);
    assert.equal(frames.filter(item => item.type === 'ready').length, 1);
    const live = await request(socketPath, { id: 'm2', action: 'status', owner });
    assert.equal(live.value.extensionVersion, '0.3.0');
    assert.equal(live.value.extensionError.code, 'EXTENSION_UNAUTHORIZED');
  } finally {
    host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('an action error crosses the socket and host.log without its URL credentials', async () => {
  const socketPath = socketPathFor('redact-error');
  const stdin = new PassThrough(), stdout = new PassThrough(), frames = [];
  stdout.on('data', createFrameDecoder(message => frames.push(message)));
  const host = await nativeHost({ stdin, stdout, socketPath, handleSignals: false, exit: () => {} });
  try {
    stdin.write(encodeFrame({ type: 'hello', version: '0.1.0', protocol: 2, sessions: [] }));
    await wait(20);
    const opening = request(socketPath, { action: 'open', owner, args: { url: 'https://example.org', name: 'redact' } });
    await wait(20);
    const command = frames.find(item => item.type === 'command' && item.action === 'open');
    stdin.write(encodeFrame({ type: 'result', id: command.id, value: { mode: 'agent', windowId: 1 } }));
    const opened = await opening;
    assert.ok(opened.value.id);

    // A single action failure whose message quotes a page URL: the socket reply and the
    // append-only host.log both have to drop the credential, while code/status survive.
    const failing = request(socketPath, { action: 'read', owner, session: opened.value.id });
    await wait(20);
    const read = frames.filter(item => item.type === 'command' && item.action === 'read').at(-1);
    stdin.write(encodeFrame({
      type: 'result', id: read.id, code: 'TAB_BUSY',
      error: 'failed at https://e.org/x?code=TOK_A#access_token=TOK_B'
    }));
    const reply = await failing;
    assert.equal(reply.code, 'TAB_BUSY');
    assert.equal(reply.status, 409);
    assert.equal(reply.error, 'failed at https://e.org/x?code=redacted#access_token=redacted');
    assert.equal(JSON.stringify(reply).includes('TOK_'), false);

    // A malformed socket frame is logged by the host and the client is dropped. The message
    // echoes the parsed body, so the log line must not repeat its token.
    const body = Buffer.from('{"token": TOK_FRAME}');
    const header = Buffer.allocUnsafe(4);
    if (endianness() === 'LE') header.writeUInt32LE(body.length, 0);
    else header.writeUInt32BE(body.length, 0);
    await new Promise(resolve => {
      const socket = connect(socketPath);
      socket.on('connect', () => socket.write(Buffer.concat([header, body])));
      socket.on('close', resolve);
      socket.on('error', resolve);
      setTimeout(resolve, 300);
    });
    await wait(40);
    const log = readFileSync(join(home, 'host.log'), 'utf8');
    assert.equal(log.includes('TOK_'), false);
    assert.match(log, /socket frame rejected/);
    assert.match(log, /"token": redacted/);
  } finally {
    host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the MCP catch redacts a token-bearing failure and keeps its code', async () => {
  const box = mkdtempSync(join(tmpdir(), 'tab-ferre-mcp-redact-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tab-ferre-test-mcp-${process.pid}`
    : join(box, 'host.sock');
  // A host stand-in: heartbeats succeed, everything else fails with a seeded message and an
  // opaque details object. The MCP layer must redact on its own, not rely on the host.
  const server = createServer(socket => {
    socket.on('data', createFrameDecoder(message => {
      if (message.action === 'heartbeat') return socket.write(encodeFrame({ id: message.id, value: { ok: true } }));
      socket.write(encodeFrame({
        id: message.id, code: 'ACTION_FAILED', status: 409,
        error: 'failed at https://e.org/x?code=TOK_MCP#access_token=TOK_MCP2',
        details: { token: 'TOK_MCP3', note: 'keep' }
      }));
    }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, '..', 'bin', 'tab-ferre.js'), 'mcp'],
    env: { ...process.env, TAB_FERRE_HOME: box, TAB_FERRE_HOST_SOCKET: socketPath, TAB_FERRE_NO_LAUNCH: '1' },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'redact-probe', version: '0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: 'tab_ferre_list', arguments: {} });
    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.code, 'ACTION_FAILED');
    assert.equal(body.details.note, 'keep');
    assert.equal(body.details.token, 'redacted');
    assert.equal(result.content[0].text.includes('TOK_MCP'), false);
    assert.match(body.error, /code=redacted#access_token=redacted/);
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(box, { recursive: true, force: true });
  }
});
