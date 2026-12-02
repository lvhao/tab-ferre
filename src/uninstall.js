import { existsSync, lstatSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { home, nativeHostName } from './config.js';
import { nativeHostDir, registryCommand, windowsRegistryKeys } from './installation.js';
import { readJson, retrySync } from './files.js';
import { removeClients } from './agent-clients.js';

const isLink = path => {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
};

function removeFile(path) {
  try {
    if (!existsSync(path) && !isLink(path)) return false;
    retrySync(() => unlinkSync(path));
    return true;
  } catch { return false; }
}

function removeDirectory(path) {
  try {
    if (!existsSync(path) && !isLink(path)) return false;
    // Remove a skill symlink without following it into ~/.agents.
    if (isLink(path)) retrySync(() => unlinkSync(path));
    else retrySync(() => rmSync(path, { recursive: true, force: true }));
    return true;
  } catch { return false; }
}

function removeAgentSkill(agentHome) {
  const paths = [
    join(agentHome, '.agents', 'skills', 'tab-ferre'),
    join(agentHome, '.claude', 'skills', 'tab-ferre'),
    join(agentHome, '.codex', 'skills', 'tab-ferre')
  ];
  return paths.filter(removeDirectory);
}

// Remove the local integration files and, unless asked to keep state, the
// runtime/state directory. Chrome owns the extension while it runs, so the
// caller still has to remove the extension in chrome://extensions and restart
// Chrome; this command cannot do that from outside the browser.
export async function uninstall({
  homeDir = home, agentHome = process.env.TAB_FERRE_AGENT_HOME || homedir(),
  clientHome = homedir(), platform = process.platform, call, remove = removeClients,
  runReg, env = process.env, keepState = false
} = {}) {
  const registryRun = runReg || (args => registryCommand(args, { env }));
  let status;
  if (call) {
    try { status = await call('status'); }
    catch (error) {
      if (!['DAEMON_OFFLINE', 'CHROME_OFFLINE'].includes(error.code)) throw error;
    }
  }
  if (status?.activeSessions || status?.pending || status?.maintenance)
    throw Object.assign(new Error('Browser tasks are active; finish them before uninstalling'), { code: 'UPDATE_BUSY' });

  const native = readJson(join(homeDir, 'native.json'));
  const removed = { nativeHost: [], registry: [], extension: false, skill: [], state: false };
  const manifests = new Set(native?.manifests || []);
  const directory = nativeHostDir({ platform, homeDir });
  if (directory) manifests.add(join(directory, `${nativeHostName}.json`));
  // A missing marker must not leave the Windows manifest or launcher behind.
  if (platform === 'win32') manifests.add(join(homeDir, `${nativeHostName}.json`));
  for (const path of manifests) if (removeFile(path)) removed.nativeHost.push(path);
  const hostFiles = new Set([
    ...(native?.hostPath ? [native.hostPath] : []),
    ...(platform === 'win32' ? [join(homeDir, 'native-host.cmd')] : [])
  ]);
  for (const path of hostFiles) if (removeFile(path)) removed.nativeHost.push(path);
  const registry = (native?.registry || [])
    .map(item => typeof item === 'string' ? item : item?.key)
    .filter(Boolean);
  const keys = platform === 'win32' ? (registry.length ? registry : windowsRegistryKeys()) : [];
  for (const key of keys) {
    const result = registryRun(['delete', key, '/f']);
    if (!result?.error && result?.status === 0) removed.registry.push(key);
  }
  for (const path of [
    join(homeDir, 'native-launcher.cjs'),
    join(homeDir, 'native.json')
  ]) if (removeFile(path)) removed.nativeHost.push(path);

  removed.extension = removeDirectory(join(homeDir, 'chrome-extension'));
  removed.skill = removeAgentSkill(agentHome);

  let clients = [];
  try {
    clients = await remove({ selection: 'auto', home: clientHome, platform, env });
  } catch (error) {
    clients = [{ ok: false, code: 'CLIENT_CONFIGURATION_FAILED', message: String(error.message).slice(0, 500) }];
  }

  if (!keepState) removed.state = removeDirectory(homeDir);

  return {
    ok: true,
    state: 'uninstalled',
    home: homeDir,
    keepState,
    removed,
    clients,
    next: [
      'Remove TabFerre from chrome://extensions and restart Chrome.',
      'If TabFerre was installed globally, run npm uninstall -g tab-ferre.',
      ...(keepState ? [] : ['Local state was removed; screenshots and PDFs you saved elsewhere were left untouched.'])
    ]
  };
}
