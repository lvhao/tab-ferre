import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { home, root } from './config.js';

export const runtimeDir = join(home, 'runtime');
const runtimeScript = join(runtimeDir, 'bin', 'tab-ferre.js');
const packaged = ['bin', 'src', 'extension', 'viewer', 'scripts', 'skills', 'README.md', 'CONTEXT.md', 'package.json'];

export const runtimeInstalled = () => existsSync(runtimeScript);

function runNpmList(source) {
  const script = process.env.npm_execpath;
  const command = script ? process.execPath : join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  if (!script && !existsSync(command)) return null;
  const result = spawnSync(command, [...(script ? [script] : []), 'ls', '--omit=dev', '--parseable', '--all'], {
    cwd: source, encoding: 'utf8'
  });
  return result.error ? null : result.stdout;
}

// Copy only the installed production tree: dev-only packages must not leak into the resident service.
export function productionModules(source = root, list = runNpmList) {
  const output = list(source);
  if (!output) return null;
  const prefix = join(source, 'node_modules') + sep;
  const paths = output.split('\n').map(line => line.trim())
    .filter(line => line.startsWith(prefix))
    .map(line => relative(source, line));
  const roots = paths.filter((path, index) =>
    !paths.some((other, position) => position !== index && path.startsWith(other + sep)));
  if (!roots.length) return null;
  const installed = new Set(roots);
  let dependencies = {};
  try { dependencies = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).dependencies || {}; }
  catch {}
  return Object.keys(dependencies).every(name => installed.has(join('node_modules', name))) ? roots : null;
}

function version(source) {
  try { return JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).version; }
  catch { return undefined; }
}

// Atomically replace the installed copy so a moved or deleted checkout no longer affects the service.
export function installRuntime({
  source = root, destination = runtimeDir, modules = productionModules(source), files = packaged
} = {}) {
  if (resolve(source) === resolve(destination)) return destination;
  const temporary = `${destination}.${randomUUID()}.tmp`, previous = `${destination}.previous`;
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  try {
    for (const entry of files) cpSync(join(source, entry), join(temporary, entry), { recursive: true, dereference: true });
    for (const entry of modules || ['node_modules']) cpSync(join(source, entry), join(temporary, entry), { recursive: true, dereference: true });
    writeFileSync(join(temporary, 'runtime.json'),
      JSON.stringify({ version: version(source), installedAt: Date.now(), source }, null, 2), { mode: 0o600 });
    rmSync(previous, { recursive: true, force: true });
    if (existsSync(destination)) renameSync(destination, previous);
    renameSync(temporary, destination);
    rmSync(previous, { recursive: true, force: true });
    return destination;
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}
