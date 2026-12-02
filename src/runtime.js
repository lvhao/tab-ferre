import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { home, root } from './config.js';
import { retrySync } from './files.js';

export const runtimeDir = join(home, 'runtime');
const packaged = ['bin', 'src', 'extension', 'skills', 'skill', 'docs', 'README.md', 'INSTALL.md', 'CONTEXT.md', 'package.json'];
// Only what actually runs the host: editing docs must not restart it.
const hashed = ['bin', 'src', 'extension', 'skills', 'package.json', 'package-lock.json'];
// Specifiers the installed runtime must be able to import. Resolving from this module keeps the
// check correct whether setup runs from a checkout, the npx cache or the installed copy.
const runtimeDependencies = ['yaml', '@modelcontextprotocol/sdk/server/index.js'];

export function dependenciesInstalled(resolve = specifier => import.meta.resolve(specifier)) {
  return runtimeDependencies.every(specifier => {
    try { resolve(specifier); return true; } catch { return false; }
  });
}

// Windows refuses to spawn a .cmd shim without a shell. Prefer npm's JS entry
// point next to node, and route the shim through cmd.exe only as a fallback.
function npmInvocation(args, { node = process.execPath, npmExecPath = process.env.npm_execpath } = {}) {
  if (npmExecPath) return { command: node, args: [npmExecPath, ...args] };
  const cli = join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(cli)) return { command: node, args: [cli, ...args] };
  const shim = join(dirname(node), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  if (process.platform === 'win32' && existsSync(shim)) {
    const quote = value => `"${String(value).replaceAll('"', '""')}"`;
    const command = [quote(shim), ...args.map(quote)].join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      // See clientRunner: cmd.exe needs an outer quote pair, and libuv must
      // pass the string through verbatim instead of escaping the quotes.
      args: ['/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true
    };
  }
  return { command: shim, args };
}

// A source checkout has no node_modules on first run, so setup installs it from the lockfile and
// one command is enough. Published installs already have hoisted dependencies and skip this.
export function installDependencies({
  source = root, node = process.execPath, npmExecPath = process.env.npm_execpath,
  spawn = spawnSync, log = message => console.error(message)
} = {}) {
  if (!existsSync(join(source, 'package-lock.json')))
    throw new Error('缺少运行依赖：请在源码目录运行 npm ci，或重新安装 tab-ferre');
  log('首次安装：正在按 package-lock.json 安装依赖…');
  const npm = npmInvocation(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { node, npmExecPath });
  const result = spawn(npm.command, npm.args, {
    cwd: source, stdio: 'inherit', windowsVerbatimArguments: npm.windowsVerbatimArguments
  });
  if (result.error) throw new Error(result.error.code === 'ENOENT'
    ? '依赖安装失败：找不到 npm，请安装 Node.js 22+（含 npm）'
    : `依赖安装失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`依赖安装失败：npm ci 退出码 ${result.status}`);
  return source;
}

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

// Content fingerprint of the shipped files, so setup can tell whether the installed copy is current.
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

// A host started from ~/.tab-ferre/runtime reports the build recorded when it was copied;
// one started from a checkout hashes the files it runs from.
export function buildId({ source = root } = {}) {
  return marker(source, 'runtime.json') || sourceFingerprint({ source });
}

function runNpmList(source) {
  const npm = npmInvocation(['ls', '--omit=dev', '--parseable', '--all']);
  if (!process.env.npm_execpath && !existsSync(npm.command) && npm.command !== (process.env.ComSpec || 'cmd.exe'))
    return null;
  const result = spawnSync(npm.command, npm.args, {
    cwd: source, encoding: 'utf8', windowsVerbatimArguments: npm.windowsVerbatimArguments
  });
  return result.error ? null : result.stdout;
}

// Copy only the installed production tree: dev-only packages must not leak into the runtime.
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

// An npx-installed package has no node_modules of its own: dependencies are hoisted into the
// parent node_modules beside the package. Copy that tree so the runtime stays self-contained.
function copyModules(source, destination) {
  const own = join(source, 'node_modules');
  if (existsSync(own)) {
    cpSync(own, join(destination, 'node_modules'), { recursive: true, dereference: true });
    return;
  }
  const parent = dirname(source);
  if (basename(parent) === 'node_modules') {
    const target = join(destination, 'node_modules');
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const self = basename(source);
    for (const entry of readdirSync(parent)) {
      if (entry === self) continue;
      cpSync(join(parent, entry), join(target, entry), { recursive: true, dereference: true });
    }
    return;
  }
  throw new Error(`Runtime dependencies not found beside ${source}; run npm ci first`);
}

// Build beside the destination; nothing running is changed until activation.
export function stageRuntime({
  source = root, destination = runtimeDir, modules = productionModules(source), files = packaged,
  build = sourceFingerprint({ source })
} = {}) {
  if (resolve(source) === resolve(destination)) return destination;
  const temporary = `${destination}.${randomUUID()}.tmp`;
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  try {
    for (const entry of files)
      if (existsSync(join(source, entry))) cpSync(join(source, entry), join(temporary, entry), { recursive: true, dereference: true });
    if (modules && modules.length) {
      for (const entry of modules)
        cpSync(join(source, entry), join(temporary, entry), { recursive: true, dereference: true });
    } else {
      copyModules(source, temporary);
    }
    writeFileSync(join(temporary, 'runtime.json'),
      JSON.stringify({ version: version(source), build, installedAt: Date.now(), source }, null, 2), { mode: 0o600 });
    return temporary;
  } catch (error) {
    retrySync(() => rmSync(temporary, { recursive: true, force: true }));
    throw error;
  }
}

export function activateRuntime(staged, {
  destination = runtimeDir, rename = renameSync
} = {}) {
  const previous = `${destination}.previous`;
  const replacing = existsSync(destination);
  if (replacing) {
    retrySync(() => rmSync(previous, { recursive: true, force: true }));
    retrySync(() => rename(destination, previous));
  }
  try { retrySync(() => rename(staged, destination)); }
  catch (error) {
    if (replacing) retrySync(() => rename(previous, destination));
    throw error;
  }
  return destination;
}

export function rollbackRuntime({ destination = runtimeDir } = {}) {
  const previous = `${destination}.previous`, failed = `${destination}.${randomUUID()}.failed`;
  if (!existsSync(previous)) return false;
  const replacing = existsSync(destination);
  if (replacing) retrySync(() => renameSync(destination, failed));
  try { retrySync(() => renameSync(previous, destination)); }
  catch (error) {
    if (replacing) retrySync(() => renameSync(failed, destination));
    throw error;
  }
  retrySync(() => rmSync(failed, { recursive: true, force: true }));
  return true;
}
