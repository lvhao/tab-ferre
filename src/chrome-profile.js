import { copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { applyEdits, modify } from 'jsonc-parser';
import { windowsExecutables } from './browser.js';

const currentPlatform = process.platform;

export function chromeDataDir({ home = homedir(), platform = currentPlatform, env = process.env } = {}) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  if (platform === 'linux') return join(home, '.config', 'google-chrome');
  if (platform === 'win32')
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');
  return null;
}

// Chrome keeps a per-user-data-dir lock while it runs. A crashed browser can
// leave a stale lock behind, so check whether the recorded pid is still alive.
// Windows does not use the POSIX symlink lock; ask the process list instead.
export function chromeRunning(dataDir, { platform = currentPlatform, run = spawnSync } = {}) {
  if (platform === 'win32') {
    const result = run('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/NH'], { encoding: 'utf8', timeout: 5000 });
    // If the process list is unavailable, prefer not to rewrite Preferences.
    if (result.error) return true;
    return /chrome\.exe/i.test(result.stdout || '');
  }
  const lock = join(dataDir, 'SingletonLock');
  try {
    if (!lstatSync(lock).isSymbolicLink()) return true;
    return liveLock(readlinkSync(lock));
  } catch {
    return false;
  }
}

function liveLock(target) {
  const pid = Number(String(target).slice(String(target).lastIndexOf('-') + 1));
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

export function chromeProfiles(dataDir) {
  let cache = {};
  try { cache = JSON.parse(readFileSync(join(dataDir, 'Local State'), 'utf8'))?.profile?.info_cache || {}; }
  catch {}
  const profiles = Object.entries(cache)
    .filter(([name]) => existsSync(join(dataDir, name, 'Preferences')))
    .sort((left, right) => (right[1]?.active_time || 0) - (left[1]?.active_time || 0))
    .map(([name]) => name);
  if (profiles.length) return profiles;
  return existsSync(join(dataDir, 'Default', 'Preferences')) ? ['Default'] : [];
}

// Developer mode is a per-profile UI preference. Chrome rewrites Preferences
// from memory, so this is only safe while Chrome is not running.
export function enableDeveloperMode({ home = homedir(), platform = currentPlatform, dataDir = chromeDataDir({ home, platform }) } = {}) {
  if (!dataDir || !existsSync(dataDir)) return { available: false, running: false, changed: 0, reason: 'CHROME_NOT_FOUND' };
  if (chromeRunning(dataDir, { platform })) return { available: true, running: true, changed: 0, reason: 'CHROME_RUNNING' };
  const profiles = chromeProfiles(dataDir);
  if (!profiles.length) return { available: false, running: false, changed: 0, reason: 'PROFILE_NOT_FOUND' };
  const changed = [], errors = [];
  for (const profile of profiles) {
    const path = join(dataDir, profile, 'Preferences');
    try {
      const text = readFileSync(path, 'utf8');
      const value = JSON.parse(text);
      if (value?.extensions?.ui?.developer_mode === true) continue;
      const backup = `${path}.tab-ferre.bak`;
      if (!existsSync(backup)) copyFileSync(path, backup);
      const next = applyEdits(text, modify(text, ['extensions', 'ui', 'developer_mode'], true,
        { formattingOptions: { insertSpaces: false } }));
      const temporary = `${path}.${randomUUID()}.tmp`;
      const mode = statSync(path).mode & 0o777;
      try {
        writeFileSync(temporary, next, { flag: 'wx', mode });
        renameSync(temporary, path);
      } finally { rmSync(temporary, { force: true }); }
      changed.push(profile);
    } catch (error) {
      errors.push({ profile, message: String(error.message).slice(0, 200) });
    }
  }
  return {
    available: true, running: false, changed: changed.length, profiles: changed, changedProfiles: changed,
    ...(errors.length ? { errors } : {})
  };
}

export function copyToClipboard(text, { platform = currentPlatform, run = spawnSync } = {}) {
  const candidates = platform === 'darwin'
    ? [['pbcopy', []]]
    : platform === 'win32'
      ? [['clip', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [command, args] of candidates) {
    const result = run(command, args, { input: text, timeout: 5000 });
    if (!result.error && result.status === 0) return command;
  }
  return null;
}

export function openChromePage(url, { platform = currentPlatform, spawn: launch = spawn, run = spawnSync, env = process.env } = {}) {
  if (platform === 'darwin') {
    const result = run('open', ['-a', 'Google Chrome', url], { timeout: 10000, stdio: 'ignore' });
    return result.error || result.status !== 0 ? null : 'open';
  }
  if (platform === 'win32') {
    for (const command of windowsExecutables({ env })) {
      try {
        const child = launch(command, [url], { detached: true, stdio: 'ignore' });
        child.unref?.();
        return command;
      } catch {}
    }
    // Fall back to the default browser when no Chromium executable is found.
    const result = run('cmd', ['/c', 'start', '', url], { timeout: 10000, stdio: 'ignore' });
    return result.error || result.status !== 0 ? null : 'cmd';
  }
  const candidates = [
    ['google-chrome', [url]], ['google-chrome-stable', [url]],
    ['chromium', [url]], ['chromium-browser', [url]]
  ];
  for (const [command, args] of candidates) {
    const found = run('which', [command], { timeout: 5000 });
    if (found.error || found.status !== 0) continue;
    try {
      const child = launch(command, args, { detached: true, stdio: 'ignore' });
      child.unref?.();
      return command;
    } catch {}
  }
  return null;
}

export function prepareExtensionPage({
  home = homedir(), platform = currentPlatform, directory,
  copy = copyToClipboard, open = openChromePage
} = {}) {
  const developerMode = enableDeveloperMode({ home, platform });
  const clipboard = directory ? copy(directory, { platform }) : null;
  const opened = open('chrome://extensions/', { platform });
  return {
    developerMode,
    copied: Boolean(clipboard),
    opened: Boolean(opened)
  };
}
