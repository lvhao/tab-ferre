import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { retrySync } from './files.js';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { home, nativeMarkerPath, protocolVersion } from './config.js';
import { installationLock } from './install-state.js';
import { readJson, writeJson } from './files.js';
import { npmPath, packageInfo, setup } from './setup.js';
import { runtimeDir } from './runtime.js';

const exec = promisify(execFile);
const day = 86400000, hour = 3600000;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const updatesPath = join(home, 'updates.json');
const downloadDir = join(home, 'update-download');

export function newerVersion(candidate, installed) {
  if (!versionPattern.test(candidate) || !versionPattern.test(installed)) return false;
  const left = candidate.split('.').map(Number), right = installed.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return false;
}

export function updateDue(state, now = Date.now()) {
  if (!state?.enabled) return false;
  if (state.lastError) return now - (state.errorAt || 0) >= hour;
  return Boolean(state.pending) || !state.checkedAt || now - state.checkedAt >= day;
}

export async function latestRelease({ fetcher = fetch } = {}) {
  const response = await fetcher('https://registry.npmjs.org/tab-ferre/latest', {
    signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' }
  });
  if (!response.ok) throw new Error(`npm registry returned ${response.status}`);
  const metadata = await response.json();
  if (metadata.name !== 'tab-ferre' || !versionPattern.test(metadata.version))
    throw new Error('npm registry returned an invalid TabFerre release');
  // A release without a protocol field predates negotiation and is protocol 1; on protocol 2
  // it is refused, so the automatic updater never crosses a protocol boundary on its own.
  if ((metadata.tabFerre?.protocol ?? 1) !== protocolVersion)
    throw Object.assign(new Error('This release needs a new protocol; ask the agent to upgrade the extension and local program together'), {
      code: 'VERSION_MISMATCH'
    });
  return metadata;
}

export async function downloadRelease(version, { run = exec } = {}) {
  if (!versionPattern.test(version)) throw new Error('Invalid release version');
  const npmCli = npmPath();
  if (!npmCli || !existsSync(npmCli)) throw new Error('npm is unavailable; let the agent rerun setup with Node.js 22+');
  retrySync(() => rmSync(downloadDir, { recursive: true, force: true }));
  mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
  // npm verifies registry tarball integrity. Updates run no package lifecycle scripts
  // and use an exact stable version from the canonical registry, never shell text.
  await run(process.execPath, [npmCli, 'install', '--prefix', downloadDir,
    '--registry=https://registry.npmjs.org', '--omit=dev', '--ignore-scripts',
    '--engine-strict', '--no-audit', '--no-fund', '--package-lock=false', `tab-ferre@${version}`], {
    timeout: 180000, maxBuffer: 2 * 1024 * 1024
  });
  const source = join(downloadDir, 'node_modules', 'tab-ferre');
  const info = packageInfo(source);
  // Same legacy default as latestRelease: a downloaded package without a protocol is protocol 1.
  if (info.name !== 'tab-ferre' || info.version !== version || (info.tabFerre?.protocol ?? 1) !== protocolVersion)
    throw new Error('Downloaded package does not match the requested release');
  return source;
}

export async function update({
  automatic = false, now = () => Date.now(), latest = latestRelease,
  download = downloadRelease, install = setup
} = {}) {
  const unlock = installationLock();
  let state = readJson(updatesPath, {});
  const save = value => { state = { ...state, ...readJson(updatesPath, {}), ...value }; writeJson(updatesPath, state); };
  try {
    if (!existsSync(join(runtimeDir, 'package.json')))
      throw Object.assign(new Error('TabFerre is not installed; run setup first'), { code: 'NOT_INSTALLED' });
    if (automatic && !updateDue(state, now())) return { ok: true, state: 'skipped' };
    const current = packageInfo(runtimeDir).version;
    let pending = state.pending;
    if (pending && !newerVersion(pending.version, current)) {
      save({ pending: null });
      retrySync(() => rmSync(downloadDir, { recursive: true, force: true }));
      return { ok: true, state: 'current', version: current };
    }
    if (!pending || !existsSync(join(pending.source, 'package.json'))) {
      const metadata = await latest();
      save({ checkedAt: now(), lastError: null, errorAt: null, pending: null });
      if (!newerVersion(metadata.version, current))
        return { ok: true, state: 'current', version: current };
      if (automatic && state.failedVersion === metadata.version)
        return { ok: true, state: 'previous_failure', version: current, failedVersion: metadata.version };
      const native = readJson(nativeMarkerPath);
      if (native?.mode === 'store' && metadata.tabFerre?.extensionId && metadata.tabFerre.extensionId !== native.id)
        throw Object.assign(new Error('This release changes the store extension ID; a new extension installation is required'), {
          code: 'VERSION_MISMATCH'
        });
      pending = { version: metadata.version, source: await download(metadata.version) };
      save({ pending });
    }
    try {
      const result = await install({ source: pending.source, clients: 'none', locked: true });
      if (result.extension?.mode === 'unpacked') result.next = [
        ...(result.next || []),
        { actor: 'human', code: 'RELOAD_UNPACKED_EXTENSION', message: 'Reload the unpacked extension to apply its updated files' }
      ];
      save({ pending: null, lastError: null, errorAt: null, updatedAt: now(), failedVersion: null });
      retrySync(() => rmSync(downloadDir, { recursive: true, force: true }));
      return { ...result, state: 'updated', previousVersion: current };
    } catch (error) {
      if (error.code !== 'UPDATE_BUSY') {
        save({ pending: null, failedVersion: pending.version });
        retrySync(() => rmSync(downloadDir, { recursive: true, force: true }));
        throw error;
      }
      return { ok: true, state: 'deferred', version: current, available: pending.version, message: error.message };
    }
  } catch (error) {
    save({ lastError: error.message, errorAt: now() });
    throw error;
  } finally { unlock(); }
}

// Chrome owns this timer's lifetime. No background service or scheduler is installed.
// The child performs slow downloads without blocking browser commands in the host.
export function scheduleUpdates({
  read = () => readJson(updatesPath), due = updateDue, launch = spawn,
  intervalMs = 60000, timers = globalThis
} = {}) {
  let child, stopped = false;
  const tick = () => {
    if (stopped || child || process.env.TAB_FERRE_AUTO_UPDATE === '0' || !due(read())) return;
    child = launch(process.execPath, [join(runtimeDir, 'bin', 'tab-ferre.js'), 'update', '--automatic', '--json'], {
      stdio: 'ignore', env: { ...process.env, TAB_FERRE_HOME: home }
    });
    const clear = () => { child = undefined; };
    child.once('exit', clear);
    child.once('error', clear);
    child.unref();
  };
  const initial = timers.setTimeout(tick, 30000), timer = timers.setInterval(tick, intervalMs);
  initial.unref?.();
  timer.unref?.();
  return () => {
    stopped = true;
    timers.clearTimeout(initial);
    timers.clearInterval(timer);
    // An installer already running is allowed to finish its transaction after
    // the old host exits; killing it here would interrupt its own commit.
  };
}
