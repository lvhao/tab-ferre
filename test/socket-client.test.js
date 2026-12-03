import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

const home = mkdtempSync(join(tmpdir(), 'tab-ferre-socket-'));
const socketPath = process.platform === 'win32'
  ? `\\\\.\\pipe\\tab-ferre-test-client-${process.pid}`
  : join(home, 'host.sock');
process.env.TAB_FERRE_HOME = home;
process.env.TAB_FERRE_HOST_SOCKET = socketPath;
const { client } = await import('../src/client.js');
const { createFrameDecoder, encodeFrame } = await import('../src/framing.js');

const owner = 'o'.repeat(43);
async function listen(handler) {
  const server = createServer(socket => {
    socket.on('data', createFrameDecoder(message => handler(message, socket)));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return server;
}
const close = server => new Promise(resolve => server.close(resolve));

test('the socket client sends one request and resolves the host value', async () => {
  const seen = [];
  const server = await listen((message, socket) => {
    seen.push(message);
    socket.write(encodeFrame({ id: message.id, value: { online: true, extension: true } }));
  });
  try {
    const call = client(owner);
    const value = await call('status');
    assert.deepEqual(value, { online: true, extension: true });
    assert.equal(seen[0].action, 'status');
    assert.equal(seen[0].owner, owner);
  } finally { await close(server); }
});

test('host errors keep their stable code and status', async () => {
  const server = await listen((message, socket) => {
    socket.write(encodeFrame({ id: message.id, error: 'Unknown session', code: 'UNKNOWN_SESSION', status: 404 }));
  });
  try {
    await assert.rejects(client(owner)('inspect', 'missing'), error =>
      error.code === 'UNKNOWN_SESSION' && error.status === 404);
  } finally { await close(server); }
});

test('host error details survive the socket for safety fields', async () => {
  const details = {
    reason: 'challenge',
    cooldownUntil: '2026-12-04T00:00:00.000Z',
    remainingMs: 3_600_000
  };
  const server = await listen((message, socket) => {
    socket.write(encodeFrame({
      id: message.id, error: 'Safety cooldown is active', code: 'COOLDOWN', status: 429, details
    }));
  });
  try {
    await assert.rejects(client(owner)('open', null, { url: 'https://www.xiaohongshu.com' }), error =>
      error.code === 'COOLDOWN' && error.status === 429 &&
      error.details.reason === 'challenge' && error.details.remainingMs === 3_600_000);
  } finally { await close(server); }
});

test('an offline host maps to DAEMON_OFFLINE so open can launch Chrome', async () => {
  await assert.rejects(client(owner)('status'), error => error.code === 'DAEMON_OFFLINE');
});

test('a snapshot retries DOCUMENT_LOADING without retrying other actions', async () => {
  let attempts = 0;
  const server = await listen((message, socket) => {
    attempts += 1;
    if (attempts === 1) socket.write(encodeFrame({ id: message.id, error: 'loading', code: 'DOCUMENT_LOADING', status: 409 }));
    else socket.write(encodeFrame({ id: message.id, value: { ok: true } }));
  });
  try {
    const call = client(owner);
    assert.deepEqual(await call('snapshot', 'session'), { ok: true });
    assert.equal(attempts, 2);
  } finally { await close(server); rmSync(home, { recursive: true, force: true }); }
});
