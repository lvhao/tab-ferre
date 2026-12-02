import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, win32 } from 'node:path';
import { home, nativeHostName, nativeMarkerPath, root } from './config.js';
import { runtimeDir } from './runtime.js';
import { writeExclusive, writePrivate } from './files.js';

export const installedDir = join(home, 'chrome-extension');

// Copy every file in the extension directory except the source manifest, which
// setup rewrites with the locally generated key. Walking the directory keeps
// new assets such as _locales from being silently left out of an install.
export function extensionSourceFiles(source = root) {
  const base = join(source, 'extension');
  const files = [];
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name !== 'manifest.json') files.push(relative(base, path));
    }
  };
  walk(base);
  return files.sort();
}

export const extensionFiles = extensionSourceFiles();

function publicKey() {
  const path = join(home, 'extension-public.der');
  if (!existsSync(path)) {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeExclusive(path, publicKey.export({ type: 'spki', format: 'der' }));
  }
  return readFileSync(path);
}

export function extensionId() {
  const key = publicKey();
  return createHash('sha256').update(key).digest('hex').slice(0, 32)
    .replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
}

export function prepareExtension({ source: packageRoot = root } = {}) {
  mkdirSync(installedDir, { recursive: true, mode: 0o700 });
  // Windows has no POSIX directory modes; chmod there only toggles read-only.
  if (process.platform !== 'win32') chmodSync(installedDir, 0o700);
  const key = publicKey(), source = join(packageRoot, 'extension');
  for (const name of extensionSourceFiles(packageRoot)) {
    const destination = join(installedDir, name);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    writePrivate(destination, readFileSync(join(source, name)));
  }
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json')));
  writePrivate(join(installedDir, 'manifest.json'), JSON.stringify({ ...manifest, key: key.toString('base64') }, null, 2));
}

// The canonical copy lives under ~/.agents/skills, which the skills CLI understands. Existing
// Claude Code and Codex installations get a symlink to it, so `npx tab-ferre setup` is enough
// even when the user has not run `npx skills add`.
export function installAgentSkill({
  source = join(root, 'skill', 'SKILL.md'),
  homeDir = process.env.TAB_FERRE_AGENT_HOME || homedir(), agents
} = {}) {
  const bytes = readFileSync(source);
  const canonical = join(homeDir, '.agents', 'skills', 'tab-ferre');
  mkdirSync(canonical, { recursive: true, mode: 0o700 });
  writePrivate(join(canonical, 'SKILL.md'), bytes);
  const installGuide = join(dirname(source), '..', 'INSTALL.md');
  if (existsSync(installGuide)) writePrivate(join(canonical, 'INSTALL.md'), readFileSync(installGuide));
  const binDir = join(dirname(source), '..', 'bin');
  const bootstrapFiles = ['bootstrap.sh', 'bootstrap.cmd', 'bootstrap.ps1'];
  const copyBootstrap = directory => {
    for (const name of bootstrapFiles) {
      const bootstrap = join(binDir, name);
      if (!existsSync(bootstrap)) continue;
      mkdirSync(join(directory, 'bin'), { recursive: true, mode: 0o700 });
      writePrivate(join(directory, 'bin', name), readFileSync(bootstrap));
    }
  };
  copyBootstrap(canonical);
  const targets = agents || [
    join(homeDir, '.claude', 'skills', 'tab-ferre'),
    join(homeDir, '.codex', 'skills', 'tab-ferre')
  ];
  const installed = [];
  for (const target of targets) {
    if (!existsSync(dirname(target))) continue;
    if (!existsSync(target)) {
      try { symlinkSync(canonical, target, 'dir'); installed.push(target); continue; } catch {}
    }
    mkdirSync(target, { recursive: true });
    writePrivate(join(target, 'SKILL.md'), bytes);
    if (existsSync(installGuide)) writePrivate(join(target, 'INSTALL.md'), readFileSync(installGuide));
    copyBootstrap(target);
    installed.push(target);
  }
  return { canonical, installed };
}

const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

export function nativeHostManifest({ id = extensionId(), hostPath } = {}) {
  return {
    name: nativeHostName,
    description: 'TabFerre native messaging host',
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`]
  };
}

export function nativeHostDir({ platform = process.platform, homeDir = homedir() } = {}) {
  if (platform === 'darwin')
    return join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');
  if (platform === 'linux')
    return join(homeDir, '.config', 'google-chrome', 'NativeMessagingHosts');
  // Chrome on Windows discovers native hosts through HKCU, not a directory.
  return null;
}

// Chrome on Windows reads native-messaging registration from the registry rather
// than scanning a directory. HKCU needs no administrator rights and covers the
// Chromium browsers TabFerre can launch.
export const windowsRegistryRoots = [
  'Software\\Google\\Chrome\\NativeMessagingHosts',
  'Software\\Microsoft\\Edge\\NativeMessagingHosts',
  'Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
  'Software\\Chromium\\NativeMessagingHosts'
];

export function windowsRegistryKeys({ name = nativeHostName, roots = windowsRegistryRoots } = {}) {
  return roots.map(root => `HKCU\\${root}\\${name}`);
}

// Run reg.exe without a shell. Tests inject their own runner; on non-Windows
// hosts this is only reached through an explicit platform override.
export function registryCommand(args, { env = process.env, run = spawnSync } = {}) {
  const executable = env.SystemRoot ? join(env.SystemRoot, 'System32', 'reg.exe') : 'reg';
  return run(executable, args, { encoding: 'utf8' });
}

const batchQuote = value => `"${String(value).replaceAll('"', '""')}"`;

// cmd.exe reads a batch file in the console code page, so a UTF-8 .cmd breaks
// when the user profile contains Chinese or other non-ASCII characters. Keep
// the file ASCII by addressing paths under the launcher directory through
// %~dp0; cmd expands it to the real Unicode path at run time.
function batchPath(target, base) {
  const path = win32.relative(base, target);
  const inside = path && !path.startsWith('..') && !win32.isAbsolute(path);
  const value = inside ? `%~dp0${path}` : target;
  return /^[\x00-\x7F]*$/.test(value) ? value : null;
}

// Install Chrome's per-user host manifest and the wrapper it executes. Nothing here needs
// administrator rights: macOS and Linux use directories under the user's home, Windows uses
// HKCU registry keys and a .cmd launcher.
export function installNativeHost({
  id = extensionId(), platform = process.platform, homeDir = homedir(), stateHome = home,
  node = process.execPath, runtime = runtimeDir, hostPath,
  browserDirs, registryKeys, runReg,
  mode = 'unpacked', npmCli, source = root, env = process.env
} = {}) {
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  const absoluteHost = resolve(hostPath || join(stateHome, platform === 'win32' ? 'native-host.cmd' : 'native-host'));
  const launcher = join(stateHome, 'native-launcher.cjs');
  // The stable launcher works even when runtime's package.json or imports are broken.
  writePrivate(launcher, readFileSync(join(source, 'src', 'native-launcher.cjs')));
  if (platform === 'win32') return installWindowsHost({
    id, stateHome, absoluteHost, launcher, node, runtime, npmCli, mode,
    browserDirs, registryKeys, runReg: runReg || (args => registryCommand(args, { env })), env
  });
  const temporary = `${absoluteHost}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary,
      `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(launcher)} "$@"\n`,
      { mode: 0o755, flag: 'wx' });
    chmodSync(temporary, 0o755);
    renameSync(temporary, absoluteHost);
  } finally { rmSync(temporary, { force: true }); }
  const dirs = browserDirs ||
    (env.TAB_FERRE_NATIVE_DIR ? [env.TAB_FERRE_NATIVE_DIR] : [nativeHostDir({ platform, homeDir })]).filter(Boolean);
  const manifests = [];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true });
    const manifestPath = join(dir, `${nativeHostName}.json`);
    writePrivate(manifestPath, JSON.stringify(nativeHostManifest({ id, hostPath: absoluteHost }), null, 2));
    manifests.push(manifestPath);
  }
  writePrivate(nativeMarkerPath, JSON.stringify({
    transport: 'native', host: nativeHostName, id, hostPath: absoluteHost,
    runtime, node, npmCli, mode, manifests, installedAt: Date.now()
  }, null, 2));
  return { id, hostPath: absoluteHost, manifests, marker: nativeMarkerPath };
}

function installWindowsHost({
  id, stateHome, absoluteHost, launcher, node, runtime, npmCli, mode,
  browserDirs, registryKeys, runReg, env
}) {
  // cmd.exe must not echo anything on stdout: that stream is the native
  // messaging channel. Forward every argument (Chrome passes the origin and
  // --parent-window) and preserve the host's exit code.
  const hostDirectory = win32.dirname(absoluteHost);
  const nodeCommand = batchPath(node, hostDirectory) || 'node';
  const launcherCommand = batchPath(launcher, hostDirectory) || launcher;
  writePrivate(absoluteHost, [
    '@echo off',
    `${batchQuote(nodeCommand)} ${batchQuote(launcherCommand)} %*`,
    'exit /b %errorlevel%',
    ''
  ].join('\r\n'));
  const primaryManifest = join(stateHome, `${nativeHostName}.json`);
  writePrivate(primaryManifest, JSON.stringify(nativeHostManifest({ id, hostPath: absoluteHost }), null, 2));
  const manifests = [primaryManifest];
  const explicitDirs = browserDirs ||
    (env.TAB_FERRE_NATIVE_DIR ? [env.TAB_FERRE_NATIVE_DIR] : []);
  for (const dir of explicitDirs.filter(Boolean)) {
    mkdirSync(dir, { recursive: true });
    const manifestPath = join(dir, `${nativeHostName}.json`);
    writePrivate(manifestPath, JSON.stringify(nativeHostManifest({ id, hostPath: absoluteHost }), null, 2));
    manifests.push(manifestPath);
  }
  // An explicit directory is the test/override hook; keep it hermetic and do
  // not touch the user's real browser registration in that case.
  const keys = explicitDirs.length ? [] : (registryKeys || windowsRegistryKeys());
  for (const key of keys) {
    const result = runReg(['add', key, '/ve', '/t', 'REG_SZ', '/d', primaryManifest, '/f']);
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(`Chrome native host registration failed for ${key}: ${String(result.stderr || '').trim() || `reg exited ${result.status}`}`);
  }
  writePrivate(nativeMarkerPath, JSON.stringify({
    transport: 'native', host: nativeHostName, id, hostPath: absoluteHost,
    runtime, node, npmCli, mode, manifests,
    registry: keys.map(key => ({ key, manifest: primaryManifest })),
    installedAt: Date.now()
  }, null, 2));
  return { id, hostPath: absoluteHost, manifests, registry: keys, marker: nativeMarkerPath };
}
