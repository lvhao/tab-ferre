import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runtimeDir } from './runtime.js';
import { clientConfigs, detectedConfigClients, installClientConfigs, removeClientConfigs } from './client-config.js';

const exec = promisify(execFile);

const cliClients = [
  {
    id: 'codex', label: 'Codex',
    args: ({ node, cli }) => ['mcp', 'add', 'tab-ferre', '--', node, cli, 'mcp'],
    verify: ['mcp', 'get', 'tab-ferre', '--json'],
    remove: ['mcp', 'remove', 'tab-ferre'],
    matches: ({ stdout, node, cli }) => {
      const value = JSON.parse(stdout), transport = value.transport || value;
      return transport.command === node &&
        JSON.stringify(transport.args) === JSON.stringify([cli, 'mcp']);
    }
  },
  {
    id: 'claude', label: 'Claude Code',
    args: ({ node, cli }) => ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'tab-ferre', '--', node, cli, 'mcp'],
    verify: ['mcp', 'get', 'tab-ferre'],
    remove: ['mcp', 'remove', '--scope', 'user', 'tab-ferre'],
    matches: ({ stdout, node, cli }) => {
      const command = stdout.match(/^\s*Command:\s*(.+)$/m)?.[1]?.trim();
      const actualArgs = stdout.match(/^\s*Args:\s*(.+)$/m)?.[1]?.trim();
      return command === node && actualArgs === `${cli} mcp`;
    }
  }
];

export const supported = [...cliClients.map(client => client.id), ...clientConfigs.map(client => client.id)];

export function findExecutable(name, path = process.env.PATH || '') {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const file = join(directory, name);
    try { accessSync(file, constants.X_OK); return file; } catch {}
  }
  return null;
}

export function clientSelection(value = 'auto') {
  if (['auto', 'none'].includes(value)) return value;
  const selected = value.split(',').map(name => name.trim()).filter(Boolean);
  if (!selected.length || selected.some(name => !supported.includes(name)))
    throw new Error(`--client must be auto, none, or a comma-separated subset of: ${supported.join(', ')}`);
  return [...new Set(selected)];
}

export async function installClients({
  selection = 'auto', runtime = runtimeDir, node = process.execPath,
  find = findExecutable, run = exec, home = homedir(), platform = process.platform
} = {}) {
  const selected = Array.isArray(selection) ? selection : clientSelection(selection);
  if (selected === 'none') return [];
  const cli = join(runtime, 'bin', 'tab-ferre.js');
  const results = [];

  for (const client of cliClients) {
    if (selected !== 'auto' && !selected.includes(client.id)) continue;
    const executable = find(client.id);
    const args = client.args({ node, cli });
    if (!executable || !existsSync(node)) {
      if (selected === 'auto') continue;
      results.push({ client: client.id, label: client.label, ok: false, code: 'CLIENT_NOT_FOUND', args });
      continue;
    }
    try {
      await run(executable, args, { timeout: 20000, maxBuffer: 1024 * 1024 });
      results.push({ client: client.id, label: client.label, ok: true });
    } catch (error) {
      // Claude and Codex reject an already registered name. Re-running setup is
      // still a success when that registration points to this installed runtime.
      // A different registration is left for the installing agent to inspect.
      let matches = false;
      try {
        const { stdout } = await run(executable, client.verify, { timeout: 20000, maxBuffer: 1024 * 1024 });
        matches = client.matches({ stdout, node, cli });
      } catch {}
      if (matches) { results.push({ client: client.id, label: client.label, ok: true, existing: true }); continue; }
      results.push({
        client: client.id, label: client.label, ok: false, code: 'CLIENT_CONFIGURATION_FAILED',
        message: String(error.stderr || error.message).trim().slice(0, 1500), executable, args
      });
    }
  }

  const configIds = selected === 'auto'
    ? detectedConfigClients({ home, platform })
    : selected.filter(id => clientConfigs.some(client => client.id === id));
  results.push(...installClientConfigs({ ids: configIds, home, platform, node, cli }));
  return results;
}

export async function removeClients({
  selection = 'auto', find = findExecutable, run = exec, home = homedir(), platform = process.platform
} = {}) {
  const selected = Array.isArray(selection) ? selection : clientSelection(selection);
  if (selected === 'none') return [];
  const results = [];

  for (const client of cliClients) {
    if (selected !== 'auto' && !selected.includes(client.id)) continue;
    const executable = find(client.id);
    if (!executable) {
      if (selected !== 'auto')
        results.push({ client: client.id, label: client.label, ok: false, code: 'CLIENT_NOT_FOUND' });
      continue;
    }
    let registered = false;
    try {
      await run(executable, client.verify, { timeout: 20000, maxBuffer: 1024 * 1024 });
      registered = true;
    } catch {}
    if (!registered) {
      if (selected !== 'auto')
        results.push({ client: client.id, label: client.label, ok: true, removed: false });
      continue;
    }
    try {
      await run(executable, client.remove, { timeout: 20000, maxBuffer: 1024 * 1024 });
      results.push({ client: client.id, label: client.label, ok: true, removed: true });
    } catch (error) {
      results.push({
        client: client.id, label: client.label, ok: false, code: 'CLIENT_CONFIGURATION_FAILED',
        message: String(error.stderr || error.message).trim().slice(0, 1500), executable, args: client.remove
      });
    }
  }

  const ids = selected === 'auto'
    ? clientConfigs.map(client => client.id)
    : selected.filter(id => clientConfigs.some(client => client.id === id));
  results.push(...removeClientConfigs({ ids, home, platform }));
  return results;
}
