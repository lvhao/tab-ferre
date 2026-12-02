import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import { clientSelection, findExecutable, installClients, removeClients, supported } from '../src/agent-clients.js';

const node = '/node/bin/node';
const runtime = '/runtime';
const cli = '/runtime/bin/tab-ferre.js';

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-clients-'));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function install(selection, home, platform = process.platform) {
  // Keep Windows config detection inside the sandbox instead of the real
  // %APPDATA%, where an installed VS Code or Claude Desktop would be picked up.
  return installClients({
    selection, home, platform, node, runtime, find: () => null, run: async () => {},
    env: { APPDATA: join(home, 'AppData', 'Roaming') }
  });
}

test('cursor config gains tab-ferre without losing existing servers', async () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, '.cursor'), { recursive: true });
    const file = join(box.home, '.cursor', 'mcp.json');
    writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } } }, null, 2));
    const [result] = await install('cursor', box.home);
    assert.equal(result.ok, true);
    assert.equal(result.existing, false);
    const value = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(value.mcpServers.other, { command: 'x', args: [] });
    assert.deepEqual(value.mcpServers['tab-ferre'], { command: node, args: [cli, 'mcp'] });
    const [again] = await install('cursor', box.home);
    assert.equal(again.existing, true);
  } finally { box.cleanup(); }
});

test('VS Code user config keeps comments and writes the servers shape', async () => {
  const box = sandbox();
  try {
    const directory = join(box.home, 'Library', 'Application Support', 'Code', 'User');
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'mcp.json');
    writeFileSync(file, '{\n  // keep this comment\n  "servers": {}\n}\n');
    const [result] = await install('vscode', box.home, 'darwin');
    assert.equal(result.ok, true);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /keep this comment/);
    const value = parseJsonc(text);
    assert.deepEqual(value.servers['tab-ferre'], { type: 'stdio', command: node, args: [cli, 'mcp'] });
  } finally { box.cleanup(); }
});

test('OpenCode uses the local mcp shape', async () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, '.config', 'opencode'), { recursive: true });
    const [result] = await install('opencode', box.home);
    assert.equal(result.ok, true);
    const value = JSON.parse(readFileSync(join(box.home, '.config', 'opencode', 'opencode.json'), 'utf8'));
    assert.deepEqual(value.mcp['tab-ferre'], { type: 'local', command: [node, cli, 'mcp'], enabled: true });
  } finally { box.cleanup(); }
});

test('Continue appends to the mcpServers list', async () => {
  const box = sandbox();
  try {
    const directory = join(box.home, '.continue');
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'config.yaml');
    writeFileSync(file, 'mcpServers:\n  - name: other\n    command: /bin/other\n');
    const [result] = await install('continue', box.home);
    assert.equal(result.ok, true);
    const value = parseYaml(readFileSync(file, 'utf8'));
    assert.equal(value.mcpServers.length, 2);
    assert.deepEqual(value.mcpServers[1], { name: 'tab-ferre', command: node, args: [cli, 'mcp'] });
  } finally { box.cleanup(); }
});

test('Goose writes the extensions map', async () => {
  const box = sandbox();
  try {
    const directory = join(box.home, '.config', 'goose');
    mkdirSync(directory, { recursive: true });
    const [result] = await install('goose', box.home);
    assert.equal(result.ok, true);
    const value = parseYaml(readFileSync(join(directory, 'config.yaml'), 'utf8'));
    assert.deepEqual(value.extensions['tab-ferre'],
      { enabled: true, type: 'stdio', name: 'tab-ferre', cmd: node, args: [cli, 'mcp'], envs: {} });
  } finally { box.cleanup(); }
});

test('Trae CN resolves the platform data directory', async () => {
  const box = sandbox();
  try {
    const directory = join(box.home, 'Library', 'Application Support', 'Trae CN', 'User');
    mkdirSync(directory, { recursive: true });
    const [result] = await install('trae-cn', box.home, 'darwin');
    assert.equal(result.ok, true);
    const value = JSON.parse(readFileSync(join(directory, 'mcp.json'), 'utf8'));
    assert.deepEqual(value.mcpServers['tab-ferre'], { command: node, args: [cli, 'mcp'] });
  } finally { box.cleanup(); }
});

test('auto detection only picks up installed clients', async () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, '.qwen'), { recursive: true });
    mkdirSync(join(box.home, '.cursor'), { recursive: true });
    const results = await install('auto', box.home);
    assert.deepEqual(results.map(item => item.client).sort(), ['cursor', 'qwen']);
  } finally { box.cleanup(); }
});

test('an explicitly selected client that is not installed reports CLIENT_NOT_FOUND', async () => {
  const box = sandbox();
  try {
    const [result] = await install('cursor', box.home);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CLIENT_NOT_FOUND');
  } finally { box.cleanup(); }
});

test('CLI client results carry the display labels used in the setup report', async () => {
  const box = sandbox();
  try {
    const results = await installClients({
      selection: 'auto', home: box.home, platform: 'linux',
      node: process.execPath, runtime, find: () => '/agents/client', run: async () => {}
    });
    const labels = Object.fromEntries(results.map(item => [item.client, item.label]));
    assert.equal(labels.codex, 'Codex');
    assert.equal(labels.claude, 'Claude Code');
  } finally { box.cleanup(); }
});

test('a missing CLI client still reports its display label', async () => {
  const box = sandbox();
  try {
    const [result] = await install('codex', box.home);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CLIENT_NOT_FOUND');
    assert.equal(result.label, 'Codex');
  } finally { box.cleanup(); }
});

test('client selection accepts only known ids', () => {
  assert.ok(supported.includes('cursor'));
  assert.ok(supported.includes('qoder-cn'));
  assert.throws(() => clientSelection('unknown-client'), /--client must be/);
});

test('removeClients removes CLI registrations and config entries without touching other servers', async () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, '.cursor'), { recursive: true });
    const cursor = join(box.home, '.cursor', 'mcp.json');
    writeFileSync(cursor, JSON.stringify({ mcpServers: { other: { command: 'x' }, 'tab-ferre': { command: 'node' } } }));
    mkdirSync(join(box.home, '.continue'), { recursive: true });
    const continueConfig = join(box.home, '.continue', 'config.yaml');
    writeFileSync(continueConfig, 'mcpServers:\n  - name: tab-ferre\n    command: node\n  - name: other\n    command: other\n');
    mkdirSync(join(box.home, '.config', 'opencode'), { recursive: true });
    const opencode = join(box.home, '.config', 'opencode', 'opencode.json');
    writeFileSync(opencode, JSON.stringify({ mcp: { other: { type: 'local' }, 'tab-ferre': { type: 'local' } } }));
    mkdirSync(join(box.home, '.config', 'goose'), { recursive: true });
    const goose = join(box.home, '.config', 'goose', 'config.yaml');
    writeFileSync(goose, 'extensions:\n  other:\n    enabled: true\n  tab-ferre:\n    enabled: true\n');
    const runs = [];
    const results = await removeClients({
      selection: 'auto', home: box.home, platform: 'linux',
      find: name => name === 'codex' ? '/agents/codex' : null,
      run: async (executable, args) => { runs.push([executable, args]); return {}; }
    });
    assert.ok(runs.some(([executable, args]) =>
      executable === '/agents/codex' && args.join(' ') === 'mcp remove tab-ferre'));
    assert.ok(results.some(item => item.client === 'codex' && item.removed));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(cursor, 'utf8')).mcpServers), ['other']);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(opencode, 'utf8')).mcp), ['other']);
    const yaml = readFileSync(continueConfig, 'utf8');
    assert.match(yaml, /name: other/);
    assert.doesNotMatch(yaml, /tab-ferre/);
    const gooseYaml = readFileSync(goose, 'utf8');
    assert.match(gooseYaml, /other:/);
    assert.doesNotMatch(gooseYaml, /tab-ferre/);
  } finally { box.cleanup(); }
});

test('Windows executable lookup honors PATHEXT', () => {
  const box = sandbox();
  try {
    const bin = join(box.home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude.cmd'), '@echo off\n');
    assert.equal(findExecutable('claude', bin, { platform: 'win32', pathext: '.EXE;.CMD' }),
      join(bin, 'claude.cmd'));
    assert.equal(findExecutable('missing', bin, { platform: 'win32' }), null);
  } finally { box.cleanup(); }
});

test('Windows CLI shims run through cmd.exe with quoted arguments', async () => {
  const calls = [];
  const result = await installClients({
    selection: 'claude', runtime: 'C:\\runtime', node: process.execPath,
    platform: 'win32', home: '/unused',
    find: () => 'C:\\agents\\claude.cmd',
    run: async (executable, args, options) => { calls.push({ executable, args, options }); }
  });
  assert.equal(result[0].ok, true);
  assert.equal(calls[0].executable, process.env.ComSpec || 'cmd.exe');
  assert.deepEqual(calls[0].args.slice(0, 3), ['/d', '/s', '/c']);
  // The outer pair survives cmd.exe /s quote stripping; the inner quotes stay
  // literal because the command is passed verbatim.
  assert.match(calls[0].args[3], /^""C:\\agents\\claude\.cmd" "mcp" "add"/);
  assert.equal(calls[0].options.windowsVerbatimArguments, true);
});
