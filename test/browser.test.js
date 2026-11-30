import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { chromeCandidates, launchChrome, waitForHost } from '../src/browser.js';

test('each platform produces launch candidates without needing admin paths', () => {
  const mac = chromeCandidates({ platform: 'darwin', env: {} });
  assert.deepEqual(mac[0], { command: 'open', args: ['-g', '-a', 'Google Chrome'] });
  const linux = chromeCandidates({ platform: 'linux', env: {} });
  assert.equal(linux[0].command, 'google-chrome');
  const win = chromeCandidates({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
    exists: path => path.endsWith('chrome.exe')
  });
  assert.ok(win.length >= 1);
  assert.match(win[0].command, /chrome\.exe$/);
  assert.deepEqual(
    chromeCandidates({ platform: 'linux', env: { TAB_FERRE_CHROME_PATH: '/opt/chrome' } }),
    [{ command: '/opt/chrome', args: [] }]
  );
});

test('launch tries candidates in order and honors TAB_FERRE_NO_LAUNCH', async () => {
  const calls = [];
  const result = await launchChrome({
    platform: 'darwin', env: {},
    runSync: (command, args) => { calls.push([command, args]); return { status: calls.length === 1 ? 1 : 0 }; }
  });
  assert.deepEqual(result, { command: 'open', args: ['-g', '-a', 'Google Chrome Canary'] });
  assert.equal(calls.length, 2);
  await assert.rejects(
    launchChrome({ platform: 'darwin', env: { TAB_FERRE_NO_LAUNCH: '1' }, runSync: () => ({ status: 0 }) }),
    error => error.code === 'CHROME_OFFLINE'
  );
});

test('linux launches the first command that actually spawns', async () => {
  const spawned = [];
  const run = command => {
    spawned.push(command);
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => command === 'google-chrome' ? child.emit('spawn') : child.emit('error', new Error('missing')));
    return child;
  };
  const result = await launchChrome({ platform: 'linux', env: {}, run });
  assert.equal(result.command, 'google-chrome');
  assert.deepEqual(spawned, ['google-chrome']);
});

test('waitForHost waits for the extension, not just the browser process', async () => {
  let attempts = 0;
  const status = await waitForHost(async () => ({ extension: ++attempts >= 3 }), { timeoutMs: 500, intervalMs: 1 });
  assert.equal(status.extension, true);
  await assert.rejects(
    waitForHost(async () => ({ extension: false }), { timeoutMs: 5, intervalMs: 1 }),
    error => error.code === 'CHROME_LAUNCH_TIMEOUT'
  );
});
