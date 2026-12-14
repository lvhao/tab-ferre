import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { root } from '../src/config.js';
import { createFrameDecoder, encodeFrame } from '../src/framing.js';

const run = promisify(execFile);

test('AC-12 CLI list parses --needs-human and rejects malformed options', async t => {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-cli-list-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tab-ferre-cli-list-${process.pid}`
    : join(home, 'host.sock');
  const seen = [];
  const server = createServer(socket => {
    socket.on('data', createFrameDecoder(message => {
      seen.push(message);
      const value = message.args?.needs_human
        ? [{ id: 'h', control: 'human' }]
        : [{ id: 'a', control: 'agent' }, { id: 'h', control: 'human' }];
      socket.write(encodeFrame({ id: message.id, value }));
    }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const env = { ...process.env, TAB_FERRE_HOME: home, TAB_FERRE_HOST_SOCKET: socketPath, TAB_FERRE_NO_LAUNCH: '1' };
  const cli = async args => {
    const { stdout } = await run(process.execPath, [join(root, 'bin', 'tab-ferre.js'), ...args], { cwd: root, env });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await cli(['list']), [{ id: 'a', control: 'agent' }, { id: 'h', control: 'human' }]);
  assert.deepEqual(seen.at(-1).args, {});
  assert.deepEqual(await cli(['list', '--needs-human']), [{ id: 'h', control: 'human' }]);
  assert.deepEqual(seen.at(-1).args, { needs_human: true });
  assert.deepEqual(await cli(['list', '--needs-human=true']), [{ id: 'h', control: 'human' }]);
  assert.deepEqual(seen.at(-1).args, { needs_human: true });
  assert.deepEqual(await cli(['list', '--needs-human=false']), [{ id: 'a', control: 'agent' }, { id: 'h', control: 'human' }]);
  assert.deepEqual(seen.at(-1).args, { needs_human: false });
  const before = seen.length;
  for (const bad of [['list', '--bogus'], ['list', '--bogus=1'], ['list', 'extra'], ['list', '--needs-human', 'extra']]) {
    await assert.rejects(run(process.execPath, [join(root, 'bin', 'tab-ferre.js'), ...bad], { cwd: root, env }),
      error => error.code === 1 && /tab-ferre:/.test(error.stderr));
  }
  assert.equal(seen.length, before, 'malformed options never reach the host');
  const { stdout: usage } = await run(process.execPath, [join(root, 'bin', 'tab-ferre.js'), '--help'], { cwd: root, env });
  assert.match(usage, /list \[--needs-human\]/);
});
