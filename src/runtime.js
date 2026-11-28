import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { home, root } from './config.js';

export const runtimeDir = join(home, 'runtime');
const runtimeScript = join(runtimeDir, 'bin', 'tab-ferre.js');
const packaged = ['bin', 'src', 'extension', 'viewer', 'scripts', 'skills', 'README.md', 'CONTEXT.md', 'package.json'];
// Only what actually runs the daemon: editing docs must not restart it.
const hashed = ['bin', 'src', 'extension', 'viewer', 'scripts', 'skills', 'package.json', 'package-lock.json'];

export const runtimeInstalled = () => existsSync(runtimeScript);

function marker(path, name) {
  try {
    const value = JSON.parse(readFileSync(join(path, name), 'utf8'));
    return value && typeof value.build === 'string' && value.build ? value.build : undefined;
  } catch { return undefined; }
}

function listFiles(path, base, files) {
  const info = statSync(path);
  if (info.isDirectory()) {
    for (const name of readdirSync(path).sort()) listFiles(join(path, name), base, files);
  } else if (info.isFile()) files.push(relative(base, path));
}

// Content fingerprint of the shipped files, so npm start can tell whether the running copy is current.
export function sourceFingerprint({ source = root, files = hashed } = {}) {
  const paths = [];
  for (const entry of files) {
    const path = join(source, entry);
    if (existsSync(path)) listFiles(path, source, paths);
  }
  const hash = createHash('sha256');
  for (const path of paths.sort()) {
    hash.update(path);
    hash.update('\0');
    hash.update(readFileSync(join(source, path)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

// A daemon started from ~/.tab-ferre/runtime reports the build recorded when it was copied;
// one started from a checkout hashes the files it runs from.
export function buildId({ source = root } = {}) {
  return marker(source, 'runtime.json') || sourceFingerprint({ source });
}

export function installedBuild({ destination = runtimeDir } = {}) {
  return marker(destination, 'runtime.json');
}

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
  source = root, destination = runtimeDir, modules = productionModules(source), files = packaged,
  build = sourceFingerprint({ source })
} = {}) {
  if (resolve(source) === resolve(destination)) return destination;
  const temporary = `${destination}.${randomUUID()}.tmp`, previous = `${destination}.previous`;
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  try {
    for (const entry of files) cpSync(join(source, entry), join(temporary, entry), { recursive: true, dereference: true });
    for (const entry of modules || ['node_modules']) cpSync(join(source, entry), join(temporary, entry), { recursive: true, dereference: true });
    writeFileSync(join(temporary, 'runtime.json'),
      JSON.stringify({ version: version(source), build, installedAt: Date.now(), source }, null, 2), { mode: 0o600 });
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
