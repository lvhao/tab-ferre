import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { home, protocolVersion, root } from './config.js';
import { installedDir, extensionFiles, nativeHostDir, registryCommand } from './installation.js';
import { buildId, runtimeDir } from './runtime.js';
import { readJson } from './files.js';

const check = (name, ok, detail, fix) => ({ name, ok, detail, ...(fix ? { fix } : {}) });
const digest = path => {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex'); } catch { return null; }
};
const tail = (path, lines = 20) => {
  let descriptor;
  try {
    descriptor = openSync(path, 'r');
    const size = statSync(path).size, length = Math.min(size, 16384);
    const buffer = Buffer.alloc(length);
    readSync(descriptor, buffer, 0, length, size - length);
    return buffer.toString('utf8').trim().split('\n').slice(-lines).join('\n');
  } catch { return ''; } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

// Read-only self-check for the local install: build skew, extension files, native host and the
// last host errors. It never starts or repairs anything; each failed check names the command that does.
export async function doctor({
  call, homeDir = home, source = root, extensionDir = installedDir,
  platform = process.platform, runReg, env = process.env
} = {}) {
  const registryRun = runReg || (args => registryCommand(args, { env }));
  const checks = [];
  const [major] = process.versions.node.split('.').map(Number);
  checks.push(check('node', major >= 22, `Node.js ${process.versions.node}`,
    major >= 22 ? undefined : '安装 Node.js 22 或更高版本'));
  const supported = ['darwin', 'linux', 'win32'].includes(platform);
  const platformName = platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform === 'win32' ? 'Windows' : platform;
  checks.push(check('platform', supported,
    supported ? platformName : `${platform}（不支持）`,
    supported ? undefined : 'TabFerre 目前支持 macOS、Linux 与 Windows'));

  const native = readJson(join(homeDir, 'native.json'));
  const keysPath = join(homeDir, 'keys.json');
  const keys = readJson(keysPath);
  let stateOk = Boolean(keys), stateDetail = keys ? `状态目录 ${homeDir}` : `缺少 ${keysPath}`;
  // Windows does not implement POSIX file modes; existence is the meaningful check there.
  if (keys && platform !== 'win32') {
    const mode = statSync(keysPath).mode & 0o777;
    stateOk = mode === 0o600;
    stateDetail = `状态目录 ${homeDir}（keys.json ${mode.toString(8)}）`;
  }
  checks.push(check('state', stateOk, stateDetail,
    stateOk ? undefined : keys ? `chmod 600 ${keysPath}` : '运行 tab-ferre setup'));

  let status;
  try { status = await call('status'); }
  catch (error) {
    checks.push(check('host', false, `本机 host 不可用：${error.message}`,
      '打开 Chrome，或运行 tab-ferre open URL 启动 Chrome'));
  }
  if (status) {
    checks.push(check('host', true, `pid ${status.pid}，构建 ${status.build || '未知'}`));
    const expected = (native?.runtime && readJson(join(native.runtime, 'runtime.json'))?.build) || buildId({ source });
    checks.push(check('build', status.build === expected,
      status.build === expected ? `构建 ${expected}` : `运行中的构建 ${status.build || '未知'} 与当前 ${expected} 不一致`,
      status.build === expected ? undefined : '重新运行 tab-ferre setup，然后重新加载扩展'));
    const extensionOk = status.extension === true;
    checks.push(check('extension', extensionOk,
      status.extension
        ? `扩展 ${status.extensionVersion || '未知版本'}`
        : `扩展未连接${status.extensionError?.message ? `：${status.extensionError.message}` : ''}`,
      extensionOk ? undefined : '打开 Chrome，在 chrome://extensions 重新加载 TabFerre；确认扩展装在当前 Chrome 配置文件'));
  }

  // Check the protocol in both modes. A version-mismatch error is a failure even though
  // `extensionProtocol` is null (the host never recorded a compatible peer); a host with no
  // extension at all is "unknown", not a failure. Detail always names both sides.
  const protocolMismatch = status?.extensionError?.code === 'VERSION_MISMATCH';
  const connectedProtocol = status?.extensionProtocol;
  const protocolKnown = protocolMismatch || Number.isInteger(connectedProtocol);
  const protocolOk = protocolKnown && !protocolMismatch && connectedProtocol === protocolVersion;
  const received = protocolMismatch ? status.extensionError?.received ?? null : connectedProtocol;
  const expectedProtocol = Number.isInteger(status?.hostProtocol) ? status.hostProtocol : protocolVersion;
  checks.push(check('extension-protocol', protocolKnown ? protocolOk : true,
    protocolKnown
      ? protocolOk
        ? `扩展协议 ${connectedProtocol}，本地程序协议 ${expectedProtocol}`
        : `扩展协议 ${received ?? '未知'}，本地程序协议 ${expectedProtocol}`
      : '扩展未连接，协议未知',
    protocolKnown && !protocolOk ? '让 Agent 更新扩展与本地程序；解压开发版需在 chrome://extensions 重新加载' : undefined));

  if (native?.mode !== 'store') {
    const stale = extensionFiles.filter(name => digest(join(source, 'extension', name)) !== digest(join(extensionDir, name)));
    checks.push(check('extension-files', stale.length === 0,
      stale.length ? `扩展目录有 ${stale.length} 个文件与源码不一致：${stale.slice(0, 4).join('、')}${stale.length > 4 ? '…' : ''}` : '扩展文件与本机源码一致',
      stale.length ? '运行 tab-ferre setup，然后在 chrome://extensions 重新加载 TabFerre' : undefined));
  }

  if (!native) {
    checks.push(check('native-host', false, '尚未运行 tab-ferre setup',
      '运行 tab-ferre setup 安装 native host'));
  } else {
    const manifestDirectory = nativeHostDir({ platform, homeDir });
    const manifestPath = native.manifests?.[0] ||
      (manifestDirectory ? join(manifestDirectory, 'com.tabferre.host.json') : null);
    const manifest = manifestPath ? readJson(manifestPath) : null;
    const originOk = Boolean(manifest?.allowed_origins?.includes(`chrome-extension://${native.id}/`));
    const wrapperOk = Boolean(native.hostPath && existsSync(native.hostPath));
    const runtimeOk = Boolean(native.runtime && existsSync(join(native.runtime, 'bin', 'tab-ferre.js')));
    const nodeOk = Boolean(native.node && existsSync(native.node));
    const registry = platform === 'win32' ? (native.registry || []) : [];
    const missingKeys = registry
      .map(item => typeof item === 'string' ? item : item?.key)
      .filter(key => {
        if (!key) return false;
        const result = registryRun(['query', key, '/ve']);
        return Boolean(result?.error) || result?.status !== 0;
      });
    const registryOk = missingKeys.length === 0;
    const ok = Boolean(manifest) && originOk && wrapperOk && runtimeOk && nodeOk && registryOk;
    const reason = !manifest ? 'manifest 缺失'
      : !originOk ? 'allowed_origins 与扩展 ID 不匹配'
        : !wrapperOk ? 'wrapper 缺失'
          : !runtimeOk ? '运行时目录缺失'
            : !nodeOk ? `Node 路径失效：${native.node}`
              : !registryOk ? `注册表项缺失：${missingKeys[0]}` : '';
    const detail = ok
      ? `native host ${native.hostPath}${registry.length ? `（${registry.length} 个注册表项）` : ''}`
      : `native host 不可用：${reason}`;
    checks.push(check('native-host', ok, detail,
      ok ? undefined : '运行 tab-ferre setup 重新安装 native host'));
  }

  const skill = join(process.env.TAB_FERRE_AGENT_HOME || homedir(), '.agents', 'skills', 'tab-ferre', 'SKILL.md');
  checks.push(check('skill', existsSync(skill),
    existsSync(skill) ? `agent skill ${skill}` : `缺少 ${skill}`,
    existsSync(skill) ? undefined : '运行 tab-ferre setup'));

  const ok = checks.every(item => item.ok);
  return {
    ok, home: homeDir, runtime: runtimeDir, checks,
    ...(!ok && { logTail: tail(join(homeDir, 'host.log')) })
  };
}
