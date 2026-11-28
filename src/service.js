import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { home, root } from './config.js';
import { launcher } from './resident.js';
import { installedBuild, installRuntime, runtimeDir, runtimeInstalled, sourceFingerprint } from './runtime.js';

const log = join(home, 'daemon.log');
const lockPath = join(home, 'update.lock');
const offline = error => error.code === 'DAEMON_OFFLINE';

function spawnDaemon() {
  const descriptor = openSync(log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [join(root, 'bin/tab-ferre.js'), 'serve'], {
      detached: true, stdio: ['ignore', descriptor, descriptor]
    });
    child.unref();
  } finally { closeSync(descriptor); }
}

// Replace the running daemon without waiting for in-flight commands. The daemon rejects new work
// and drops whatever it was running with an "outcome unknown" error before it exits.
async function stopDaemon(call) {
  try { return await call('shutdown'); }
  catch (error) {
    if (offline(error)) return null;
    // A stale keep-alive socket can fail before the request is delivered. Probe once: an
    // unreachable daemon has nothing to interrupt, a stopping one is already on its way out.
    if (error.status === 503) {
      const result = await probe(call);
      if (!result.status) return null;
      if (result.status.draining) { await waitStopped(call); return { stopped: true, interrupted: 0 }; }
    }
    throw error;
  }
}

async function probe(call) {
  try { return { status: await call('status') }; }
  catch (error) { if (offline(error)) return {}; throw error; }
}

const ready = status => Boolean(status) && !status.draining;

async function waitOffline(call) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!(await probe(call)).status) return;
    await wait(100);
  }
  throw new Error('Daemon did not stop; rerun npm start to reinstall the resident service');
}

async function waitStopped(call, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!(await probe(call)).status) return;
    await wait(100);
  }
}

// npm start and CLI/MCP auto-start must not race: while an update holds this lock, callers wait
// instead of starting the old copy again. Reentrant so installResident can run inside updateService.
let lockDepth = 0;
function holdLock(file) {
  if (lockDepth++ > 0) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ pid: process.pid, until: Date.now() + 120000 }), { mode: 0o600 });
}
function releaseLock(file) {
  if (--lockDepth > 0) return;
  try {
    const held = JSON.parse(readFileSync(file, 'utf8'));
    if (held.pid === process.pid) rmSync(file, { force: true });
  } catch {}
}
async function waitForUpdate(file) {
  for (let attempt = 0; attempt < 300; attempt++) {
    let lock;
    try { lock = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; await wait(100); continue; }
    if (!Number.isInteger(lock.pid) || lock.pid === process.pid || !(lock.until > Date.now())) return;
    try { process.kill(lock.pid, 0); } catch { return; }
    await wait(100);
  }
}

export async function ensureRunning(call, { launchd = launcher, lockFile = lockPath, spawn = spawnDaemon } = {}) {
  let result = await probe(call);
  if (ready(result.status)) return result.status;
  await waitForUpdate(lockFile);
  result = await probe(call);
  if (ready(result.status)) return result.status;
  if (result.status?.draining) {
    await waitStopped(call);
    result = await probe(call);
    if (ready(result.status)) return result.status;
  }
  let failure;
  if (launchd.installed()) {
    try { await launchd.start(); } catch (error) { failure = error; }
  } else spawn();
  for (let attempt = 0; attempt < 50; attempt++) {
    await wait(100);
    result = await probe(call);
    if (ready(result.status)) return result.status;
  }
  throw new Error(`${failure ? `Resident service failed: ${failure.message}. ` : ''}Daemon did not start; see ${log}`);
}

// Install a self-contained copy under ~/.tab-ferre/runtime so the service survives checkout moves.
export async function installResident(call, options = {}) {
  const {
    launchd = launcher, snapshot = installRuntime, lockFile = lockPath, spawn = spawnDaemon,
    build = sourceFingerprint()
  } = options;
  if (!launchd.supported) return '';
  await waitForUpdate(lockFile);
  holdLock(lockFile);
  try {
    const drained = await stopDaemon(call);
    launchd.unload();
    await waitOffline(call);
    snapshot({ build });
    try { await launchd.install(); }
    catch (error) {
      launchd.remove();
      throw new Error(`常驻服务安装失败：${error.message}`);
    }
    await ensureRunning(call, { launchd, lockFile, spawn });
    const note = `常驻服务已就绪：登录后自动启动，异常退出后自动重启。\n运行位置：${runtimeDir}\n日志：${log}`;
    return drained?.interrupted
      ? `${note}\n已中断 ${drained.interrupted} 个正在执行的命令；这些调用会返回 outcome unknown，请重新观察后再继续。`
      : note;
  } finally { releaseLock(lockFile); }
}

// npm start runs this: replace a stale daemon or runtime copy, and leave a current one untouched.
export async function updateService(call, options = {}) {
  const {
    launchd = launcher, snapshot = installRuntime, lockFile = lockPath, spawn = spawnDaemon,
    build = sourceFingerprint(), installed = installedBuild(), node = process.execPath,
    expectedRoot = resolve(launchd.supported ? runtimeDir : root)
  } = options;
  await waitForUpdate(lockFile);
  holdLock(lockFile);
  try {
    let result = await probe(call);
    if (result.status?.draining) {
      await waitStopped(call);
      result = await probe(call);
    }
    const running = result.status || null;
    const current = Boolean(running) && running.build === build && running.node === node
      && resolve(running.root || '') === expectedRoot;
    // The resident copy matters even while the daemon is stopped: the next launchd start would
    // load it. A missing matches() in tests falls back to the coarse installed check.
    const plistCurrent = typeof launchd.matches === 'function'
      ? launchd.matches()
      : launchd.installed() && runtimeInstalled();
    const installedCurrent = launchd.supported ? installed === build && plistCurrent : true;
    if (current && installedCurrent) {
      await ensureRunning(call, { launchd, lockFile, spawn });
      return { updated: false, build, note: launchd.supported ? `常驻服务已是最新（构建 ${build}），无需重启。` : '' };
    }
    if (!running && installedCurrent) {
      await ensureRunning(call, { launchd, lockFile, spawn });
      return { updated: false, build, note: launchd.supported ? `常驻服务已是最新（构建 ${build}）。` : '' };
    }
    if (launchd.supported) {
      const note = await installResident(call, { launchd, snapshot, lockFile, spawn, build });
      return { updated: true, build, note };
    }
    await stopDaemon(call);
    await waitOffline(call);
    await ensureRunning(call, { launchd, lockFile, spawn });
    return { updated: true, build, note: `后台服务已更新并重启（构建 ${build}）。` };
  } finally { releaseLock(lockFile); }
}

export async function startService(call, options = {}) {
  const { launchd = launcher } = options;
  if (launchd.supported && (!launchd.installed() || !runtimeInstalled())) await installResident(call, options);
  return ensureRunning(call, options);
}

export async function stopService(call, { launchd = launcher } = {}) {
  const resident = launchd.installed();
  if (resident) launchd.unload();
  try { return await call('shutdown'); }
  catch (error) {
    if (resident && offline(error)) return { stopped: true };
    throw error;
  }
}

export async function uninstallService(call, { launchd = launcher } = {}) {
  const removed = launchd.installed();
  if (launchd.supported) launchd.remove();
  try { await call('shutdown'); } catch {}
  return { removed, file: launchd.file };
}

export function residentStatus({ launchd = launcher } = {}) {
  return {
    supported: launchd.supported,
    installed: launchd.installed(),
    file: launchd.file,
    runtime: runtimeDir,
    runtimeInstalled: runtimeInstalled()
  };
}

export function onDemand(call) {
  return async (action, session, args) => {
    const deadline = Date.now() + 30000;
    for (;;) {
      try {
        let status = await ensureRunning(call);
        if (action === 'open' && !status.extension) {
          for (let attempt = 0; attempt < 12 && !status.extension; attempt++) {
            await wait(250);
            status = await call('status');
          }
        }
        return await call(action, session, args);
      } catch (error) {
        // DAEMON_OFFLINE means the connection was refused, so nothing ran yet; DAEMON_UPDATING is
        // rejected before execution. Both are safe to retry while an update swaps the daemon.
        if (Date.now() < deadline && (error.code === 'DAEMON_OFFLINE' || error.code === 'DAEMON_UPDATING')) {
          await wait(200);
          continue;
        }
        throw error;
      }
    }
  };
}
