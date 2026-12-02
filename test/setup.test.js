import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-setup-'));
process.env.TAB_FERRE_HOME = directory;
process.env.TAB_FERRE_AGENT_HOME = directory;
process.env.TAB_FERRE_NATIVE_DIR = join(directory, 'NativeMessagingHosts');
const { setup, extensionChoice, reserveHost } = await import('../src/setup.js');
const { installClients } = await import('../src/agent-clients.js');
const { installationLock } = await import('../src/install-state.js');
const offline = async () => { throw Object.assign(new Error('offline'), { code: 'DAEMON_OFFLINE' }); };

test('agent setup installs and smoke-checks the real runtime, then returns exactly the store handoff', async () => {
  try {
    const id = 'a'.repeat(32);
    const result = await setup({ extension: 'store', id, clients: 'none', call: offline });
    assert.equal(result.ok, true);
    assert.equal(result.ready, false);
    assert.equal(result.state, 'needs_human');
    assert.equal(result.autoUpdate, false); // A checkout never opts into public updates silently.
    assert.deepEqual(result.next.map(item => item.code), ['INSTALL_STORE_EXTENSION']);
    assert.equal(existsSync(join(directory, 'chrome-extension')), false);
    assert.equal(existsSync(join(result.skill.canonical, 'INSTALL.md')), true);
    assert.equal(existsSync(join(result.skill.canonical, 'bin', 'bootstrap.sh')), true);
    assert.equal(existsSync(join(result.skill.canonical, 'bin', 'bootstrap.cmd')), true);
    assert.equal(existsSync(join(result.skill.canonical, 'bin', 'bootstrap.ps1')), true);
    const manifest = JSON.parse(readFileSync(join(directory, 'NativeMessagingHosts', 'com.tabferre.host.json')));
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`]);
    const { stdout } = await exec(result.mcp.command, [result.mcp.args[0], 'verify-runtime'], { timeout: 15000 });
    assert.equal(JSON.parse(stdout).protocol, 1);

    const before = readFileSync(join(result.runtime, 'runtime.json'), 'utf8');
    const busy = async action => {
      if (action === 'status') return { activeSessions: 1 };
      throw Object.assign(new Error('tasks active'), { code: 'UPDATE_BUSY' });
    };
    await assert.rejects(setup({ clients: 'none', call: busy }), error => error.code === 'UPDATE_BUSY');
    assert.equal(readFileSync(join(result.runtime, 'runtime.json'), 'utf8'), before);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('invalid installation input is rejected as JSON without starting the browser', async () => {
  try {
    await exec(process.execPath, ['bin/tab-ferre.js', 'setup', '--extension-id', 'bad', '--json']);
    assert.fail('setup should reject an invalid ID');
  } catch (error) {
    const result = JSON.parse(error.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.state, 'failed');
    assert.match(result.error, /extension-id/);
  }
  assert.throws(() => extensionChoice({ extension: 'store', previous: null }), error => error.code === 'STORE_NOT_CONFIGURED');
});

test('legacy hosts request setup with Chrome closed instead of an endless restart loop', async () => {
  await assert.rejects(reserveHost(async action => {
    if (action === 'status') return { online: true };
    throw Object.assign(new Error('unknown session'), { code: 'UNKNOWN_SESSION' });
  }), error => error.code === 'HOST_MIGRATION_REQUIRED' && /while Chrome is closed/.test(error.message));
});

test('client registration uses absolute paths and separate argument arrays', async () => {
  const calls = [];
  const result = await installClients({
    selection: 'auto', runtime: '/path with spaces/runtime', home: directory,
    find: name => `/agents/${name}`,
    run: async (executable, args) => { calls.push({ executable, args }); },
    env: { APPDATA: join(directory, 'AppData', 'Roaming') }
  });
  assert.equal(result.every(item => item.ok), true);
  assert.deepEqual(calls[0].args.slice(-3), [process.execPath, '/path with spaces/runtime/bin/tab-ferre.js', 'mcp']);
  assert.ok(calls[1].args.includes('user'));
  assert.ok(calls[1].args.includes('--transport'));
});

test('a matching existing client registration makes repeated setup successful', async () => {
  const runtime = '/installed/runtime';
  const result = await installClients({
    selection: 'claude', runtime, find: () => '/agents/claude',
    run: async (_command, args) => {
      if (args[1] === 'add') throw new Error('already exists');
      return { stdout: `tab-ferre:\n  Command: ${process.execPath}\n  Args: ${runtime}/bin/tab-ferre.js mcp\n` };
    }
  });
  assert.equal(result[0].ok, true);
  assert.equal(result[0].existing, true);
  assert.equal(result[0].label, 'Claude Code');
});

test('a live installation owns the shared lock and unlock is repeatable', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'tab-ferre-lock-'));
  try {
    const unlock = installationLock(temporary);
    assert.throws(() => installationLock(temporary), error => error.code === 'UPDATE_BUSY');
    unlock();
    unlock();
    installationLock(temporary)();
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
