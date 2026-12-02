import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { uninstall } from '../src/uninstall.js';
import { removeClientConfigs } from '../src/client-config.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tab-ferre-uninstall-'));
  const homeDir = join(root, 'state'), agentHome = join(root, 'agent'), clientHome = join(root, 'client');
  const extension = join(homeDir, 'chrome-extension');
  mkdirSync(extension, { recursive: true });
  writeFileSync(join(extension, 'manifest.json'), '{}');
  const manifest = join(homeDir, 'manifests', 'com.tabferre.host.json');
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(manifest, '{}');
  const hostPath = join(homeDir, 'native-host');
  writeFileSync(hostPath, '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(homeDir, 'native-launcher.cjs'), '');
  writeFileSync(join(homeDir, 'native.json'), JSON.stringify({
    id: 'a'.repeat(32), hostPath, manifests: [manifest], runtime: join(homeDir, 'runtime')
  }));
  mkdirSync(join(homeDir, 'runtime', 'bin'), { recursive: true });
  writeFileSync(join(homeDir, 'keys.json'), JSON.stringify({ cli: 'c' }), { mode: 0o600 });

  const canonical = join(agentHome, '.agents', 'skills', 'tab-ferre');
  mkdirSync(canonical, { recursive: true });
  writeFileSync(join(canonical, 'SKILL.md'), '---\nname: tab-ferre\n---\n');
  mkdirSync(join(agentHome, '.claude', 'skills'), { recursive: true });
  try {
    symlinkSync(canonical, join(agentHome, '.claude', 'skills', 'tab-ferre'), 'dir');
  } catch {
    // Windows may require elevated privileges for symlinks; installAgentSkill
    // falls back to a copy there, so mirror that layout.
    mkdirSync(join(agentHome, '.claude', 'skills', 'tab-ferre'), { recursive: true });
    writeFileSync(join(agentHome, '.claude', 'skills', 'tab-ferre', 'SKILL.md'), '---\nname: tab-ferre\n---\n');
  }

  const cursor = join(clientHome, '.cursor', 'mcp.json');
  mkdirSync(dirname(cursor), { recursive: true });
  writeFileSync(cursor, JSON.stringify({
    mcpServers: { other: { command: 'other' }, 'tab-ferre': { command: 'node' } }
  }));
  const continueConfig = join(clientHome, '.continue', 'config.yaml');
  mkdirSync(dirname(continueConfig), { recursive: true });
  writeFileSync(continueConfig, 'mcpServers:\n  - name: tab-ferre\n    command: node\n  - name: other\n    command: other\n');
  return { root, homeDir, agentHome, clientHome, extension, manifest, hostPath, cursor, continueConfig };
}

const removeConfigs = ({ home, platform }) => removeClientConfigs({ home, platform });

test('uninstall removes native integration, skill links, client entries and state', async () => {
  const box = fixture();
  try {
    const result = await uninstall({
      homeDir: box.homeDir, agentHome: box.agentHome, clientHome: box.clientHome, platform: 'linux',
      call: async () => ({ activeSessions: 0, pending: 0 }), remove: removeConfigs
    });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'uninstalled');
    assert.equal(existsSync(box.manifest), false);
    assert.equal(existsSync(box.hostPath), false);
    assert.equal(existsSync(box.extension), false);
    assert.equal(existsSync(box.homeDir), false);
    assert.equal(existsSync(join(box.agentHome, '.agents', 'skills', 'tab-ferre')), false);
    assert.equal(existsSync(join(box.agentHome, '.claude', 'skills', 'tab-ferre')), false);
    const cursor = JSON.parse(readFileSync(box.cursor, 'utf8'));
    assert.deepEqual(Object.keys(cursor.mcpServers), ['other']);
    const continueText = readFileSync(box.continueConfig, 'utf8');
    assert.match(continueText, /name: other/);
    assert.doesNotMatch(continueText, /tab-ferre/);
    assert.ok(result.clients.some(item => item.client === 'cursor' && item.removed));
    assert.ok(result.clients.some(item => item.client === 'continue' && item.removed));
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('uninstall removes Windows registry registrations', async () => {
  const box = fixture();
  try {
    const marker = JSON.parse(readFileSync(join(box.homeDir, 'native.json'), 'utf8'));
    const keys = ['HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.tabferre.host'];
    writeFileSync(join(box.homeDir, 'native.json'), JSON.stringify({
      ...marker, registry: keys.map(key => ({ key, manifest: box.manifest }))
    }));
    const calls = [];
    const result = await uninstall({
      homeDir: box.homeDir, agentHome: box.agentHome, clientHome: box.clientHome, platform: 'win32',
      call: async () => ({ activeSessions: 0 }), remove: removeConfigs,
      runReg: args => { calls.push(args); return { status: 0, stdout: '' }; }
    });
    assert.deepEqual(calls, [['delete', keys[0], '/f']]);
    assert.deepEqual(result.removed.registry, keys);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('uninstall refuses to remove an active installation', async () => {
  const box = fixture();
  try {
    await assert.rejects(
      uninstall({
        homeDir: box.homeDir, agentHome: box.agentHome, clientHome: box.clientHome, platform: 'linux',
        call: async () => ({ activeSessions: 1 }), remove: removeConfigs
      }),
      error => error.code === 'UPDATE_BUSY'
    );
    assert.equal(existsSync(box.manifest), true);
    assert.equal(existsSync(box.homeDir), true);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('keep-state leaves logs and runtime while removing integrations', async () => {
  const box = fixture();
  try {
    const result = await uninstall({
      homeDir: box.homeDir, agentHome: box.agentHome, clientHome: box.clientHome, platform: 'linux',
      call: async () => ({ activeSessions: 0 }), remove: removeConfigs, keepState: true
    });
    assert.equal(result.keepState, true);
    assert.equal(existsSync(box.homeDir), true);
    assert.equal(existsSync(join(box.homeDir, 'keys.json')), true);
    assert.equal(existsSync(box.manifest), false);
    assert.equal(existsSync(box.extension), false);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});
