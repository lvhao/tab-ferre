import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runtimeDir } from './runtime.js';

const exec = promisify(execFile);
const supported = ['codex', 'claude'];

export function findExecutable(name, path = process.env.PATH || '') {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const file = join(directory, name);
    try { accessSync(file, constants.X_OK); return file; } catch {}
  }
  return null;
}

export function clientSelection(value = 'auto') {
  if (['auto', 'none'].includes(value)) return value;
  const selected = value.split(',');
  if (!selected.length || selected.some(name => !supported.includes(name)))
    throw new Error('--client must be auto, none, codex, claude, or codex,claude');
  return [...new Set(selected)];
}

export async function installClients({
  selection = 'auto', runtime = runtimeDir, node = process.execPath,
  find = findExecutable, run = exec
} = {}) {
  const selected = Array.isArray(selection) ? selection : clientSelection(selection);
  if (selected === 'none') return [];
  const names = selected === 'auto' ? supported.filter(name => find(name)) : selected;
  const results = [];
  for (const name of names) {
    const executable = find(name);
    const args = name === 'codex'
      ? ['mcp', 'add', 'tab-ferre', '--', node, join(runtime, 'bin', 'tab-ferre.js'), 'mcp']
      : ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'tab-ferre', '--', node, join(runtime, 'bin', 'tab-ferre.js'), 'mcp'];
    if (!executable || !existsSync(node)) {
      results.push({ client: name, ok: false, code: 'CLIENT_NOT_FOUND', args });
      continue;
    }
    try {
      await run(executable, args, { timeout: 20000, maxBuffer: 1024 * 1024 });
      results.push({ client: name, ok: true });
    } catch (error) {
      // Claude rejects an already registered name. Re-running setup is still a
      // success when that registration already points to this installed runtime.
      // A different registration is left for the installing agent to inspect.
      let matches = false;
      try {
        const getArgs = ['mcp', 'get', 'tab-ferre', ...(name === 'codex' ? ['--json'] : [])];
        const { stdout } = await run(executable, getArgs, { timeout: 20000, maxBuffer: 1024 * 1024 });
        if (name === 'codex') {
          const value = JSON.parse(stdout), transport = value.transport || value;
          matches = transport.command === node &&
            JSON.stringify(transport.args) === JSON.stringify([join(runtime, 'bin', 'tab-ferre.js'), 'mcp']);
        } else {
          const command = stdout.match(/^\s*Command:\s*(.+)$/m)?.[1]?.trim();
          const actualArgs = stdout.match(/^\s*Args:\s*(.+)$/m)?.[1]?.trim();
          matches = command === node && actualArgs === `${join(runtime, 'bin', 'tab-ferre.js')} mcp`;
        }
      } catch {}
      if (matches) { results.push({ client: name, ok: true, existing: true }); continue; }
      results.push({
        client: name, ok: false, code: 'CLIENT_CONFIGURATION_FAILED',
        message: String(error.stderr || error.message).trim().slice(0, 1500), executable, args
      });
    }
  }
  return results;
}
