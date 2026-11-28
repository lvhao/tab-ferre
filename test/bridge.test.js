import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import WebSocket from 'ws';

const home = mkdtempSync(join(tmpdir(), 'tab-ferre-bridge-'));
const probe = createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
process.env.TAB_FERRE_HOME = home;
process.env.TAB_FERRE_PORT = String(port);
const { Bridge } = await import('../src/bridge.js');
const origin = `chrome-extension://${'a'.repeat(32)}`;
writeFileSync(join(home, 'extension.json'), JSON.stringify({ origin, key: 'paired-key' }));

test('the bridge accepts the paired extension and rejects any other key', async () => {
  const server = createServer();
  const bridge = new Bridge(server, () => {});
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  try {
    const rejected = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin });
    const closed = new Promise(resolve => rejected.on('close', code => resolve(code)));
    await new Promise(resolve => rejected.on('open', resolve));
    rejected.send(JSON.stringify({ type: 'hello', key: 'wrong-key', sessions: [] }));
    assert.equal(await closed, 1008);
    assert.equal(bridge.ws, null);
    assert.equal(bridge.error.code, 'EXTENSION_UNAUTHORIZED');

    const current = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin });
    const ready = new Promise(resolve => current.on('message', data => {
      const message = JSON.parse(data);
      if (message.type === 'ready') resolve(message);
    }));
    await new Promise(resolve => current.on('open', resolve));
    current.send(JSON.stringify({ type: 'hello', key: 'paired-key', version: '0.1.0', sessions: [] }));
    await ready;
    assert.deepEqual(bridge.info, { version: '0.1.0' });
    assert.equal(bridge.error, null);
    current.terminate();
  } finally {
    bridge.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});
