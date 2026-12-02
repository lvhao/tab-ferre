import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fail } from './config.js';
import { codes } from './errors.js';

const macApps = ['Google Chrome', 'Google Chrome Canary', 'Microsoft Edge', 'Brave Browser', 'Chromium'];
const linuxCommands = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge'];

// Chromium browsers install under these per-user and machine-wide roots on Windows.
export function windowsExecutables({ env = process.env, exists = existsSync } = {}) {
  const roots = [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
  const names = [
    join('Google', 'Chrome', 'Application', 'chrome.exe'),
    join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
  ];
  return roots.flatMap(root => names.map(name => join(root, name))).filter(path => exists(path));
}

export function chromeCandidates({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (env.TAB_FERRE_CHROME_PATH) return [{ command: env.TAB_FERRE_CHROME_PATH, args: [] }];
  if (platform === 'darwin') return macApps.map(name => ({ command: 'open', args: ['-g', '-a', name] }));
  if (platform === 'win32')
    return windowsExecutables({ env, exists }).map(command => ({ command, args: [] }));
  return linuxCommands.map(command => ({ command, args: [] }));
}

function spawnDetached(run, candidate) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = run(candidate.command, candidate.args, { detached: true, stdio: 'ignore' }); }
    catch (error) { reject(error); return; }
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      child.off?.('error', finish);
      child.off?.('spawn', ready);
      if (error) reject(error);
      else { child.unref?.(); resolve(); }
    };
    const ready = () => finish();
    child.once('error', finish);
    child.once('spawn', ready);
  });
}

// Launch the user's real Chrome without taking focus where the platform allows it. The caller
// waits for the native host before issuing the command, so a cold browser start is not a failure.
export async function launchChrome({
  platform = process.platform, env = process.env, run = spawn, runSync = spawnSync
} = {}) {
  if (['1', 'true', 'yes', 'on'].includes(String(env.TAB_FERRE_NO_LAUNCH || '').toLowerCase()))
    throw fail('Chrome launch is disabled by TAB_FERRE_NO_LAUNCH', 503, codes.CHROME_OFFLINE);
  const candidates = chromeCandidates({ platform, env });
  for (const candidate of candidates) {
    try {
      if (platform === 'darwin') {
        const result = runSync(candidate.command, candidate.args, { stdio: 'ignore' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`${candidate.command} exited ${result.status}`);
      } else {
        await spawnDetached(run, candidate);
      }
      return candidate;
    } catch {}
  }
  throw fail('Chrome was not found; install Chrome or set TAB_FERRE_CHROME_PATH', 503, codes.CHROME_OFFLINE);
}

export function chromeWaitMs(env = process.env) {
  const value = Number(env.TAB_FERRE_CHROME_WAIT_MS || 30000);
  return Number.isFinite(value) && value >= 1000 ? value : 30000;
}

export async function waitForHost(call, {
  timeoutMs = chromeWaitMs(), intervalMs = 250, now = Date.now
} = {}) {
  const deadline = now() + timeoutMs;
  let last = 'host offline';
  for (;;) {
    try {
      const status = await call('status');
      if (status?.extension) return status;
      last = 'extension offline';
    } catch (error) { last = error.code || error.message; }
    if (now() >= deadline) {
      throw fail(
        `Chrome did not connect within ${Math.round(timeoutMs / 1000)}s (${last}); check that the TabFerre extension is installed, enabled, and loaded in the Chrome profile that opened`,
        504, codes.CHROME_LAUNCH_TIMEOUT
      );
    }
    await wait(intervalMs);
  }
}
