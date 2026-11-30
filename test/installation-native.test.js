import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'tab-ferre-native-install-'));
process.env.TAB_FERRE_HOME = home;
const { installNativeHost, nativeHostDir } = await import('../src/installation.js');

test('installs a per-user wrapper, manifest and transport marker without elevation', () => {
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
  rmSync(home, { recursive: true, force: true });
});

test('reports the per-user manifest directory for each platform', () => {
  assert.match(nativeHostDir({ platform: 'darwin', homeDir: '/Users/x' }),
    /Library\/Application Support\/Google\/Chrome\/NativeMessagingHosts$/);
  assert.match(nativeHostDir({ platform: 'linux', homeDir: '/home/x' }),
    /\.config\/google-chrome\/NativeMessagingHosts$/);
  assert.equal(nativeHostDir({ platform: 'win32', homeDir: 'C:\\Users\\x' }), null);
});
