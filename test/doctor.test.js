import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor } from '../src/doctor.js';
import { extensionFiles } from '../src/installation.js';
import { root } from '../src/config.js';
import { buildId } from '../src/runtime.js';

const launchd = { supported: false, installed: () => false, file: '/tmp/none.plist' };

function fixture() {
  const homeDir = mkdtempSync(join(tmpdir(), 'tab-ferre-doctor-'));
  const extensionDir = join(homeDir, 'chrome-extension');
  mkdirSync(extensionDir, { recursive: true });
  for (const name of extensionFiles) copyFileSync(join(root, 'extension', name), join(extensionDir, name));
  writeFileSync(join(homeDir, 'keys.json'), JSON.stringify({ client: 'a', cli: 'c' }), { mode: 0o600 });
  writeFileSync(join(homeDir, 'extension.json'), JSON.stringify({ origin: 'chrome-extension://x', key: 'k' }), { mode: 0o600 });
  writeFileSync(join(extensionDir, 'setup.json'), JSON.stringify({ port: 17373, origin: 'chrome-extension://x' }));
  return { homeDir, extensionDir };
}

test('doctor reports a healthy install and names the fix for an offline extension', async () => {
  const { homeDir, extensionDir } = fixture();
  try {
    const online = {
      online: true, pid: 42, build: buildId(), draining: false,
      extension: true, extensionVersion: '0.1.0', extensionError: null
    };
    const result = await doctor({ call: async action => {
      assert.equal(action, 'status');
      return online;
    }, homeDir, extensionDir, launchd });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.equal(result.checks.find(item => item.name === 'extension').ok, true);

    const offline = { ...online, extension: false, extensionError: { code: 'EXTENSION_OFFLINE', message: 'Extension disconnected' } };
    const failed = await doctor({ call: async () => offline, homeDir, extensionDir, launchd });
    assert.equal(failed.ok, false);
    const extension = failed.checks.find(item => item.name === 'extension');
    assert.equal(extension.ok, false);
    assert.match(extension.fix, /重新加载 TabFerre/);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
