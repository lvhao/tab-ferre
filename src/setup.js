import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { home, nativeMarkerPath, protocolVersion, root, settings } from './config.js';
import { client } from './client.js';
import { extensionId, installAgentSkill, installedDir, installNativeHost, prepareExtension } from './installation.js';
import { activateRuntime, buildId, rollbackRuntime, runtimeDir, stageRuntime } from './runtime.js';
import { installationLock } from './install-state.js';
import { readJson, writeJson } from './files.js';
import { clientSelection, installClients } from './agent-clients.js';
import { prepareExtensionPage } from './chrome-profile.js';

const exec = promisify(execFile);
const idPattern = /^[a-p]{32}$/;
export const packageInfo = (source = root) => JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));

export function npmPath() {
  const nodeDirectory = dirname(process.execPath);
  for (const path of [
    process.env.npm_execpath,
    join(nodeDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDirectory, 'npm')
  ]) {
    if (!path) continue;
    try {
      const real = realpathSync(path);
      if (real.endsWith('npm-cli.js')) return real;
    } catch {}
  }
  return readJson(nativeMarkerPath)?.npmCli;
}

export function extensionChoice({ source = root, extension = 'auto', id, previous = readJson(nativeMarkerPath) } = {}) {
  if (!['auto', 'store', 'unpacked'].includes(extension)) throw new Error('--extension must be auto, store, or unpacked');
  if (id && !idPattern.test(id)) throw new Error('--extension-id must contain exactly 32 letters a–p');
  const storeId = id || packageInfo(source).tabFerre?.extensionId || (previous?.mode === 'store' ? previous.id : null);
  if (storeId && !idPattern.test(storeId)) throw new Error('Invalid Chrome Web Store extension ID');
  const mode = extension === 'auto' ? (storeId ? 'store' : 'unpacked') : extension;
  if (mode === 'store' && !storeId)
    throw Object.assign(new Error('The store extension ID has not been configured for this release'), { code: 'STORE_NOT_CONFIGURED' });
  return { mode, id: mode === 'store' ? storeId : null };
}

export async function verifyRuntime(directory, { run = exec } = {}) {
  const { stdout } = await run(process.execPath, [join(directory, 'bin', 'tab-ferre.js'), 'verify-runtime'], {
    timeout: 20000, maxBuffer: 1024 * 1024
  });
  const result = JSON.parse(stdout);
  if (result.name !== 'tab-ferre' || result.protocol !== protocolVersion)
    throw new Error('Downloaded runtime is incompatible with this installer');
  return result;
}

// The host grants this only when all tabs (including human-controlled tabs) are
// finished. New commands are rejected until commit/abort or the reservation expires.
export async function reserveHost(call) {
  try { return (await call('maintenance', null, { operation: 'begin' })).token; }
  catch (error) {
    if (error.code === 'DAEMON_OFFLINE' || error.code === 'CHROME_OFFLINE') return null;
    if (error.code === 'UPDATE_BUSY') throw error;
    if (['UNKNOWN_SESSION', 'UNKNOWN_ACTION', 'INVALID_REQUEST'].includes(error.code))
      throw Object.assign(new Error('This old host has no maintenance support. Finish browser tasks, quit Chrome, run setup while Chrome is closed, then reopen Chrome'), {
        code: 'HOST_MIGRATION_REQUIRED'
      });
    throw error;
  }
}

export async function waitForBuild(call, build, { timeoutMs = 12000 } = {}) {
  const until = Date.now() + timeoutMs;
  do {
    try {
      const status = await call('status');
      if (status.build === build && status.extension) return status;
    } catch {}
    await wait(250);
  } while (Date.now() < until);
  return null;
}

export async function setup({
  source = root, extension = 'auto', id, clients = 'auto', autoUpdate, openExtensionPage = false,
  call = client(), register = installClients, verify = verifyRuntime, locked = false
} = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22)
    throw Object.assign(new Error('Node.js 22+ is required; run the agent bootstrap'), { code: 'NODE_TOO_OLD' });
  if (!['darwin', 'linux', 'win32'].includes(process.platform))
    throw Object.assign(new Error('TabFerre supports macOS, Linux and Windows. See INSTALL.md for platform support.'), {
      code: 'UNSUPPORTED_PLATFORM'
    });
  const selection = clientSelection(clients);
  const choice = extensionChoice({ source, extension, id });
  const unlock = locked ? () => {} : installationLock();
  let staged, token, activated = false, committed = false;
  const previousNative = readJson(nativeMarkerPath);
  try {
    settings();
    let running;
    try { running = await call('status'); }
    catch (error) {
      if (!['DAEMON_OFFLINE', 'CHROME_OFFLINE'].includes(error.code)) throw error;
    }
    if (running?.activeSessions || running?.pending || running?.maintenance)
      throw Object.assign(new Error('Browser tasks are active; finish them before applying the update'), { code: 'UPDATE_BUSY' });
    if (resolve(source) !== resolve(runtimeDir)) {
      staged = stageRuntime({ source });
      await verify(staged);
    }
    token = await reserveHost(call);
    if (staged) { activateRuntime(staged); staged = undefined; activated = true; }
    if (choice.mode === 'unpacked') prepareExtension({ source: runtimeDir });
    const host = installNativeHost({
      id: choice.id || extensionId(), mode: choice.mode, npmCli: npmPath(), source: runtimeDir
    });
    const skill = installAgentSkill({ source: join(runtimeDir, 'skill', 'SKILL.md') });
    const updatesPath = join(home, 'updates.json'), previous = readJson(updatesPath, {});
    const published = source.split(/[\\/]/).includes('node_modules');
    const enabled = autoUpdate ?? previous.enabled ?? published;
    writeJson(updatesPath, { ...previous, enabled, checkedAt: previous.checkedAt || 0 });
    const restarting = Boolean(token);
    if (token) {
      await call('maintenance', null, { operation: 'commit', token });
      token = undefined;
    }
    committed = true;
    const clientResults = await register({ selection });
    let status;
    try { status = await call('status'); } catch {}
    const expected = buildId({ source: runtimeDir });
    const changingExtension = Boolean(previousNative && previousNative.id !== host.id);
    if (!changingExtension && (restarting || (status && status.build !== expected))) {
      status = await waitForBuild(call, expected);
      if (!status) {
        let actual;
        try { actual = await call('status'); } catch {}
        if (actual && actual.build !== expected)
          throw Object.assign(new Error('The new host failed to start; the previous runtime has been restored'), { code: 'UPDATE_ROLLED_BACK' });
      }
    }
    const connected = Boolean(status?.extension && status.build === expected);
    const next = clientResults.filter(item => !item.ok).map(item => ({
      actor: 'agent', code: item.code, client: item.client,
      message: item.message || 'Install this client or use the returned MCP configuration'
    }));
    if (!connected && restarting && !changingExtension) next.push({
      actor: 'agent', code: 'HOST_RECONNECTING',
      message: 'Wait for Chrome to reconnect, then retry status and doctor'
    });
    if (!connected && (!restarting || changingExtension)) next.push({
      actor: 'human', code: choice.mode === 'store' ? 'INSTALL_STORE_EXTENSION' : 'LOAD_UNPACKED_EXTENSION',
      ...(choice.mode === 'store'
        ? { url: `https://chromewebstore.google.com/detail/${host.id}` }
        : { url: 'chrome://extensions', directory: installedDir }),
      message: choice.mode === 'store'
        ? 'Confirm Add to Chrome in the Web Store, then let the agent resume verification'
        : 'Load this unpacked extension (or reload it if already installed), then let the agent resume verification'
    });
    const unpacked = next.find(item => item.code === 'LOAD_UNPACKED_EXTENSION');
    if (openExtensionPage && unpacked)
      unpacked.browser = prepareExtensionPage({ directory: installedDir });
    return {
      ok: true, ready: connected && next.every(item => item.actor !== 'agent'),
      state: next.some(item => item.actor === 'agent') ? 'agent_action_required' : connected ? 'ready' : 'needs_human',
      version: packageInfo(runtimeDir).version, runtime: runtimeDir,
      extension: { mode: choice.mode, id: host.id, connected }, skill, clients: clientResults,
      autoUpdate: enabled, next,
      mcp: { command: process.execPath, args: [join(runtimeDir, 'bin', 'tab-ferre.js'), 'mcp'] }
    };
  } catch (error) {
    if (activated && !committed && rollbackRuntime()) {
      // Restore managed integration files from the working version before the
      // old host is allowed to accept browser commands again.
      if (previousNative) {
        installNativeHost({ ...previousNative, source });
        if (previousNative.mode !== 'store') prepareExtension({ source: runtimeDir });
        installAgentSkill({ source: join(runtimeDir, 'skill', 'SKILL.md') });
      }
    }
    throw error;
  } finally {
    if (token) await call('maintenance', null, { operation: 'abort', token }).catch(() => {});
    if (staged) rmSync(staged, { recursive: true, force: true });
    unlock();
  }
}
