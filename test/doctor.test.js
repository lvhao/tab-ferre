import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { doctor } from '../src/doctor.js';
import { extensionFiles } from '../src/installation.js';
import { root } from '../src/config.js';
import { buildId } from '../src/runtime.js';

function fixture() {
  const homeDir = mkdtempSync(join(tmpdir(), 'tab-ferre-doctor-'));
  const extensionDir = join(homeDir, 'chrome-extension');
  mkdirSync(extensionDir, { recursive: true });
  for (const name of extensionFiles) {
    mkdirSync(dirname(join(extensionDir, name)), { recursive: true });
    copyFileSync(join(root, 'extension', name), join(extensionDir, name));
  }
  writeFileSync(join(homeDir, 'keys.json'), JSON.stringify({ cli: 'c' }), { mode: 0o600 });

  const id = 'a'.repeat(32), hostPath = join(homeDir, 'native-host'), runtime = join(homeDir, 'runtime');
  writeFileSync(hostPath, '#!/bin/sh\n', { mode: 0o755 });
  mkdirSync(join(runtime, 'bin'), { recursive: true });
  writeFileSync(join(runtime, 'bin', 'tab-ferre.js'), '');
  const manifestPath = join(homeDir, 'NativeMessagingHosts', 'com.tabferre.host.json');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify({
    name: 'com.tabferre.host',
    allowed_origins: [`chrome-extension://${id}/`]
  }));
  writeFileSync(join(homeDir, 'native.json'), JSON.stringify({
    id, hostPath, runtime, node: process.execPath, manifests: [manifestPath]
  }));
  const skill = join(homeDir, '.agents', 'skills', 'tab-ferre', 'SKILL.md');
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, '---\nname: tab-ferre\n---\n');
  process.env.TAB_FERRE_AGENT_HOME = homeDir;
  return { homeDir, extensionDir };
}

test('doctor reports a healthy native install and names the fix for an offline extension', async () => {
  const { homeDir, extensionDir } = fixture();
  try {
    const online = {
      online: true, pid: 42, build: buildId(), transport: 'native',
      extension: true, extensionVersion: '0.1.0', extensionError: null
    };
    const result = await doctor({ call: async action => {
      assert.equal(action, 'status');
      return online;
    }, homeDir, extensionDir });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.equal(result.checks.find(item => item.name === 'native-host').ok, true);
    assert.equal(result.checks.find(item => item.name === 'extension').ok, true);

    const offline = { ...online, extension: false, extensionError: { code: 'EXTENSION_OFFLINE', message: 'Extension disconnected' } };
    const failed = await doctor({ call: async () => offline, homeDir, extensionDir });
    assert.equal(failed.ok, false);
    const extension = failed.checks.find(item => item.name === 'extension');
    assert.equal(extension.ok, false);
    assert.match(extension.fix, /重新加载 TabFerre/);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('store installs check the installed build and protocol without requiring unpacked files', async () => {
  const { homeDir, extensionDir } = fixture();
  try {
    const markerPath = join(homeDir, 'native.json');
    const native = JSON.parse(readFileSync(markerPath));
    writeFileSync(markerPath, JSON.stringify({ ...native, mode: 'store' }));
    writeFileSync(join(native.runtime, 'runtime.json'), JSON.stringify({ build: 'installed-build' }));
    rmSync(extensionDir, { recursive: true, force: true });
    const result = await doctor({
      homeDir, extensionDir, call: async () => ({
        online: true, pid: 42, build: 'installed-build', extension: true,
        extensionVersion: '8.0.0', extensionProtocol: 2, hostProtocol: 2
      })
    });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.equal(result.checks.some(item => item.name === 'extension-files'), false);
    assert.equal(result.checks.find(item => item.name === 'extension-protocol').ok, true);
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});

test('a version mismatch fails extension-protocol in both modes with expected/received', async () => {
  const { homeDir, extensionDir } = fixture();
  try {
    const mismatch = {
      online: true, pid: 42, build: buildId(), transport: 'native',
      extension: false, extensionVersion: null, extensionProtocol: null,
      hostVersion: '0.3.0', hostProtocol: 2,
      extensionError: { code: 'VERSION_MISMATCH', message: 'Extension and host protocols differ', received: 1 }
    };
    // Unpacked mode.
    const unpacked = await doctor({ call: async () => mismatch, homeDir, extensionDir });
    const check = unpacked.checks.find(item => item.name === 'extension-protocol');
    assert.equal(check.ok, false);
    assert.match(check.detail, /1/);
    assert.match(check.detail, /2/);
    assert.equal(unpacked.ok, false);

    // Store mode: the same check must exist and fail, not be skipped.
    const markerPath = join(homeDir, 'native.json');
    const native = JSON.parse(readFileSync(markerPath));
    writeFileSync(markerPath, JSON.stringify({ ...native, mode: 'store' }));
    const store = await doctor({ call: async () => mismatch, homeDir, extensionDir });
    const storeCheck = store.checks.find(item => item.name === 'extension-protocol');
    assert.ok(storeCheck, 'store mode still checks the protocol');
    assert.equal(storeCheck.ok, false);
    assert.match(storeCheck.detail, /1/);
    assert.match(storeCheck.detail, /2/);
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});

test('doctor does not fail extension-protocol when the extension is simply not connected', async () => {
  const { homeDir, extensionDir } = fixture();
  try {
    const disconnected = {
      online: true, pid: 42, build: buildId(), transport: 'native',
      extension: false, extensionVersion: null, extensionProtocol: null,
      hostVersion: '0.3.0', hostProtocol: 2,
      extensionError: { code: 'EXTENSION_OFFLINE', message: 'Extension disconnected' }
    };
    const result = await doctor({ call: async () => disconnected, homeDir, extensionDir });
    const check = result.checks.find(item => item.name === 'extension-protocol');
    assert.equal(check.ok, true);
    assert.match(check.detail, /未知/);
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});

test('doctor verifies Windows registry registrations', async () => {
  const { homeDir, extensionDir } = fixture();
  try {
    const markerPath = join(homeDir, 'native.json');
    const native = JSON.parse(readFileSync(markerPath, 'utf8'));
    const key = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.tabferre.host';
    writeFileSync(markerPath, JSON.stringify({
      ...native, registry: [{ key, manifest: native.manifests[0] }]
    }));
    const calls = [];
    const online = { online: true, pid: 42, build: buildId(), extension: true, extensionVersion: '0.1.0' };
    const result = await doctor({
      homeDir, extensionDir, platform: 'win32',
      runReg: args => { calls.push(args); return { status: 0, stdout: '' }; },
      call: async () => online
    });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.deepEqual(calls, [['query', key, '/ve']]);

    const missing = await doctor({
      homeDir, extensionDir, platform: 'win32',
      runReg: () => ({ status: 1, stderr: 'not found' }),
      call: async () => online
    });
    assert.equal(missing.ok, false);
    assert.match(missing.checks.find(item => item.name === 'native-host').detail, /注册表项缺失/);
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});
