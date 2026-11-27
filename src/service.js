import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { home, root } from './config.js';
import { launcher } from './resident.js';
import { installRuntime, runtimeDir, runtimeInstalled } from './runtime.js';

const log = join(home, 'daemon.log');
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

async function shutdown(call) {
  try { await call('shutdown'); }
  catch (error) { if (!offline(error)) throw error; }
}

async function waitOffline(call) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try { await call('status'); }
    catch (error) { if (offline(error)) return; throw error; }
    await wait(100);
  }
  throw new Error('Daemon did not stop; rerun npm start to reinstall the resident service');
}

export async function ensureRunning(call, { launchd = launcher } = {}) {
  try { return await call('status'); }
  catch (error) { if (!offline(error)) throw error; }
  let failure;
  if (launchd.installed()) {
    try { await launchd.start(); } catch (error) { failure = error; }
  } else spawnDaemon();
  for (let attempt = 0; attempt < 50; attempt++) {
    await wait(100);
    try { return await call('status'); }
    catch (error) { if (!offline(error)) throw error; }
  }
  throw new Error(`${failure ? `Resident service failed: ${failure.message}. ` : ''}Daemon did not start; see ${log}`);
}

// Install a self-contained copy under ~/.tab-ferre/runtime so the service survives checkout moves.
export async function installResident(call, { launchd = launcher, snapshot = installRuntime } = {}) {
  if (!launchd.supported) return '';
  launchd.unload();
  await shutdown(call);
  await waitOffline(call);
  snapshot();
  try { await launchd.install(); }
  catch (error) {
    launchd.remove();
    throw new Error(`常驻服务安装失败：${error.message}`);
  }
  await ensureRunning(call, { launchd });
  return `常驻服务已就绪：登录后自动启动，异常退出后自动重启。\n运行位置：${runtimeDir}\n日志：${log}`;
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
    let status = await ensureRunning(call);
    if (action === 'open' && !status.extension) {
      for (let attempt = 0; attempt < 12 && !status.extension; attempt++) {
        await wait(250);
        status = await call('status');
      }
    }
    return call(action, session, args);
  };
}
