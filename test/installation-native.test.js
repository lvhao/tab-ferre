import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'tab-ferre-native-install-'));
process.env.TAB_FERRE_HOME = home;
const { installNativeHost, nativeHostDir, windowsRegistryKeys } = await import('../src/installation.js');

function reset() {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
}

test('installs a per-user wrapper, manifest and transport marker without elevation', { skip: process.platform === 'win32' }, () => {
  reset();
  const id = 'a'.repeat(32);
  const browserDir = join(home, 'NativeMessagingHosts');
  const hostPath = join(home, 'native-host');
  const result = installNativeHost({
    id, platform: 'darwin', homeDir: home, stateHome: home,
    node: '/usr/local/bin/node', runtime: join(home, 'runtime'),
    hostPath, browserDirs: [browserDir]
  });
  assert.equal(result.id, id);
  assert.equal(statSync(hostPath).mode & 0o777, 0o755);
  const wrapper = readFileSync(hostPath, 'utf8');
  assert.match(wrapper, /^#!\/bin\/sh/);
  assert.match(wrapper, /native-launcher\.cjs' "\$@"/);
  assert.match(readFileSync(join(home, 'native-launcher.cjs'), 'utf8'), /runtime.*previous/);
  const manifest = JSON.parse(readFileSync(result.manifests[0], 'utf8'));
  assert.deepEqual(manifest, {
    name: 'com.tabferre.host',
    description: 'TabFerre native messaging host',
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`]
  });
  assert.equal(statSync(result.manifests[0]).mode & 0o777, 0o600);
  const marker = JSON.parse(readFileSync(join(home, 'native.json'), 'utf8'));
  assert.equal(marker.transport, 'native');
  assert.equal(marker.hostPath, hostPath);
});

test('reports the per-user manifest directory for each platform', () => {
  assert.match(nativeHostDir({ platform: 'darwin', homeDir: '/Users/x' }),
    /Library\/Application Support\/Google\/Chrome\/NativeMessagingHosts$/);
  assert.match(nativeHostDir({ platform: 'linux', homeDir: '/home/x' }),
    /\.config\/google-chrome\/NativeMessagingHosts$/);
  // Windows registers native hosts in HKCU instead of scanning a directory.
  assert.equal(nativeHostDir({ platform: 'win32', homeDir: 'C:\\Users\\x' }), null);
});

test('installs a Windows .cmd launcher and registers native messaging in HKCU', () => {
  reset();
  const id = 'b'.repeat(32);
  const calls = [];
  const result = installNativeHost({
    id, platform: 'win32', homeDir: home, stateHome: home,
    node: 'C:\\Program Files\\nodejs\\node.exe', runtime: join(home, 'runtime'),
    runReg: args => { calls.push(args); return { status: 0, stdout: '', stderr: '' }; }
  });
  assert.equal(result.hostPath, join(home, 'native-host.cmd'));
  const wrapper = readFileSync(result.hostPath, 'utf8');
  assert.match(wrapper, /^@echo off\r\n/);
  // A real Windows host resolves node relative to %~dp0 when both live on the
  // same drive; the simulated path on another platform stays absolute.
  assert.match(wrapper, /"(?:%~dp0[^"]*|C:\\Program Files\\nodejs\\node\.exe)" "%~dp0native-launcher\.cjs" %\*/);
  assert.match(wrapper, /exit \/b %errorlevel%/);
  const manifest = JSON.parse(readFileSync(result.manifests[0], 'utf8'));
  assert.equal(manifest.path, result.hostPath);
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`]);
  assert.deepEqual(result.registry, windowsRegistryKeys());
  assert.equal(calls.length, 4);
  for (const [index, call] of calls.entries()) {
    assert.deepEqual(call, ['add', windowsRegistryKeys()[index], '/ve', '/t', 'REG_SZ', '/d', result.manifests[0], '/f']);
  }
  const marker = JSON.parse(readFileSync(join(home, 'native.json'), 'utf8'));
  assert.deepEqual(marker.registry.map(item => item.key), windowsRegistryKeys());
  assert.equal(marker.registry[0].manifest, result.manifests[0]);
});

test('an explicit Windows manifest directory skips real registry writes', () => {
  reset();
  const browserDir = join(home, 'NativeMessagingHosts');
  const result = installNativeHost({
    id: 'c'.repeat(32), platform: 'win32', homeDir: home, stateHome: home,
    node: 'C:\\node\\node.exe', runtime: join(home, 'runtime'),
    browserDirs: [browserDir],
    runReg: () => { throw new Error('registry must not be touched'); }
  });
  assert.equal(result.registry.length, 0);
  assert.equal(result.manifests.length, 2);
  assert.equal(readFileSync(join(browserDir, 'com.tabferre.host.json'), 'utf8').includes('native-host.cmd'), true);
});

test('a failed Windows registry write is reported instead of claiming success', () => {
  reset();
  assert.throws(() => installNativeHost({
    id: 'd'.repeat(32), platform: 'win32', homeDir: home, stateHome: home,
    node: 'C:\\node\\node.exe', runtime: join(home, 'runtime'),
    runReg: () => ({ status: 1, stderr: 'access denied' })
  }), /access denied/);
});

test('a Windows launcher keeps non-ASCII user paths out of the batch file', () => {
  reset();
  const userHome = join(home, '用户');
  const stateHome = join(userHome, '.tab-ferre');
  const node = join(stateHome, 'node', 'node.exe');
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, '');
  const result = installNativeHost({
    id: 'e'.repeat(32), platform: 'win32', homeDir: userHome, stateHome,
    node, runtime: join(stateHome, 'runtime'),
    runReg: () => ({ status: 0, stdout: '', stderr: '' })
  });
  const wrapper = readFileSync(result.hostPath, 'utf8');
  assert.match(wrapper, /"%~dp0node\\node\.exe" "%~dp0native-launcher\.cjs" %\*/);
  assert.doesNotMatch(wrapper, /用户/);
});
