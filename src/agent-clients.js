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

export function findExecutable(
  name, path = process.env.PATH || '',
  { platform = process.platform, pathext = process.env.PATHEXT } = {}
) {
  const separator = platform === 'win32' ? ';' : delimiter;
  const extensions = String(pathext || '.COM;.EXE;.BAT;.CMD')
    .split(';').filter(Boolean).map(extension => extension.toLowerCase());
  const candidates = platform === 'win32' && !/\.[^\\/]+$/.test(name)
    ? [...new Set(extensions)].map(extension => `${name}${extension}`)
    : [name];
  for (const directory of path.split(separator).map(item => item.replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const candidate of candidates) {
      const file = join(directory, candidate);
      try {
        if (platform === 'win32') { if (existsSync(file)) return file; }
        else { accessSync(file, constants.X_OK); return file; }
      } catch {}
    }
  }
  return null;
}

// Windows ships CLI agents as .cmd shims. Node refuses to execFile a batch file
// directly, so route those through cmd.exe. cmd.exe /s strips the first and
// last quote of the command string, so add an outer pair around the quoted
// command; windowsVerbatimArguments keeps libuv from backslash-escaping the
// inner quotes, which cmd.exe does not parse.
function clientRunner(run, platform, env = process.env) {
  return (executable, args, options) => {
    if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) return run(executable, args, options);
    const quote = value => `"${String(value).replaceAll('"', '""')}"`;
    const command = [quote(executable), ...args.map(quote)].join(' ');
    return run(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], {
      ...options, windowsVerbatimArguments: true
    });
  };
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
  find = findExecutable, run = exec, home = homedir(), platform = process.platform,
  env = process.env
} = {}) {
  const selected = Array.isArray(selection) ? selection : clientSelection(selection);
  if (selected === 'none') return [];
  const cli = join(runtime, 'bin', 'tab-ferre.js');
  const invoke = clientRunner(run, platform, env);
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
      await invoke(executable, args, { timeout: 20000, maxBuffer: 1024 * 1024 });
      results.push({ client: client.id, label: client.label, ok: true });
    } catch (error) {
      // Claude and Codex reject an already registered name. Re-running setup is
      // still a success when that registration points to this installed runtime.
      // A different registration is left for the installing agent to inspect.
      let matches = false;
      try {
        const { stdout } = await invoke(executable, client.verify, { timeout: 20000, maxBuffer: 1024 * 1024 });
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
    ? detectedConfigClients({ home, platform, env })
    : selected.filter(id => clientConfigs.some(client => client.id === id));
  results.push(...installClientConfigs({ ids: configIds, home, platform, node, cli, env }));
  return results;
}

export async function removeClients({
  selection = 'auto', find = findExecutable, run = exec, home = homedir(),
  platform = process.platform, env = process.env
} = {}) {
  const selected = Array.isArray(selection) ? selection : clientSelection(selection);
  if (selected === 'none') return [];
  const invoke = clientRunner(run, platform, env);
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
      await invoke(executable, client.verify, { timeout: 20000, maxBuffer: 1024 * 1024 });
      registered = true;
    } catch {}
    if (!registered) {
      if (selected !== 'auto')
        results.push({ client: client.id, label: client.label, ok: true, removed: false });
      continue;
    }
    try {
      await invoke(executable, client.remove, { timeout: 20000, maxBuffer: 1024 * 1024 });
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
  results.push(...removeClientConfigs({ ids, home, platform, env }));
  return results;
}
