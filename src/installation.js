import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { home, nativeHostName, nativeMarkerPath, root } from './config.js';
import { runtimeDir } from './runtime.js';
import { writePrivate } from './files.js';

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
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      writeFileSync(temp, publicKey.export({ type: 'spki', format: 'der' }), { mode: 0o600, flag: 'wx' });
      try { linkSync(temp, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { rmSync(temp, { force: true }); }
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
  chmodSync(installedDir, 0o700);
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
  const bootstrap = join(dirname(source), '..', 'bin', 'bootstrap.sh');
  const copyBootstrap = directory => {
    if (!existsSync(bootstrap)) return;
    mkdirSync(join(directory, 'bin'), { recursive: true, mode: 0o700 });
    writePrivate(join(directory, 'bin', 'bootstrap.sh'), readFileSync(bootstrap));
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
  return null;
}

// Install Chrome's per-user host manifest and the wrapper it executes. Nothing here needs
// administrator rights: macOS and Linux use directories under the user's home, and the wrapper
// is a plain executable script.
export function installNativeHost({
  id = extensionId(), platform = process.platform, homeDir = homedir(), stateHome = home,
  node = process.execPath, runtime = runtimeDir, hostPath = join(stateHome, 'native-host'),
  browserDirs, mode = 'unpacked', npmCli, source = root
} = {}) {
  if (platform === 'win32')
    throw new Error('Native messaging host registration on Windows is not implemented yet');
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  const absoluteHost = resolve(hostPath);
  const launcher = join(stateHome, 'native-launcher.cjs');
  // The stable launcher works even when runtime's package.json or imports are broken.
  writePrivate(launcher, readFileSync(join(source, 'src', 'native-launcher.cjs')));
  const temporary = `${absoluteHost}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary,
      `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(launcher)} "$@"\n`,
      { mode: 0o755, flag: 'wx' });
    chmodSync(temporary, 0o755);
    renameSync(temporary, absoluteHost);
  } finally { rmSync(temporary, { force: true }); }
  const dirs = browserDirs ||
    (process.env.TAB_FERRE_NATIVE_DIR ? [process.env.TAB_FERRE_NATIVE_DIR] : [nativeHostDir({ platform, homeDir })]).filter(Boolean);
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
