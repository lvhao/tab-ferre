import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { home, port, root } from './config.js';
import { installedDir, extensionFiles } from './installation.js';
import { buildId, runtimeDir } from './runtime.js';
import { residentStatus } from './service.js';

const check = (name, ok, detail, fix) => ({ name, ok, detail, ...(fix ? { fix } : {}) });
const digest = path => {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex'); } catch { return null; }
};
const readJson = path => {
  try { return JSON.parse(readFileSync(path)); } catch { return null; }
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

// Read-only self-check for the local install: build skew, pairing, extension files, resident
// state and the last daemon errors. It never starts or repairs anything; each failed check names
// the command that does.
export async function doctor({ call, homeDir = home, source = root, extensionDir = installedDir, launchd } = {}) {
  const checks = [];
  const [major] = process.versions.node.split('.').map(Number);
  checks.push(check('node', major >= 22, `Node.js ${process.versions.node}`,
    major >= 22 ? undefined : '安装 Node.js 22 或更高版本'));

  const keysPath = join(homeDir, 'keys.json');
  const keys = readJson(keysPath);
  let stateOk = Boolean(keys), stateDetail = keys ? `状态目录 ${homeDir}` : `缺少 ${keysPath}`;
  if (keys) {
    const mode = statSync(keysPath).mode & 0o777;
    stateOk = mode === 0o600;
    stateDetail = `状态目录 ${homeDir}（keys.json ${mode.toString(8)}）`;
  }
  checks.push(check('state', stateOk, stateDetail,
    stateOk ? undefined : keys ? `chmod 600 ${keysPath}` : '运行 npm start'));

  let status;
  try { status = await call('status'); }
  catch (error) {
    checks.push(check('daemon', false, `本机服务不可用：${error.message}`, '运行 npm start（或 tab-ferre start）'));
  }
  if (status) {
    checks.push(check('daemon', true,
      `pid ${status.pid}，构建 ${status.build || '未知'}${status.draining ? '（正在更新）' : ''}`));
    const expected = buildId({ source });
    checks.push(check('build', status.build === expected,
      status.build === expected ? `构建 ${expected}` : `运行中的构建 ${status.build || '未知'} 与当前 ${expected} 不一致`,
      status.build === expected ? undefined : '重新运行 npm start 更新并重启服务'));
    const extensionOk = status.extension === true;
    checks.push(check('extension', extensionOk,
      status.extension
        ? `扩展 ${status.extensionVersion || '未知版本'}`
        : `扩展未连接${status.extensionError?.message ? `：${status.extensionError.message}` : ''}`,
      extensionOk ? undefined : '打开 Chrome，运行 npm start，然后在 chrome://extensions 重新加载 TabFerre'));
  }

  const stale = extensionFiles.filter(name => digest(join(source, 'extension', name)) !== digest(join(extensionDir, name)));
  checks.push(check('extension-files', stale.length === 0,
    stale.length ? `扩展目录有 ${stale.length} 个文件与源码不一致：${stale.slice(0, 4).join('、')}${stale.length > 4 ? '…' : ''}` : '扩展文件与本机源码一致',
    stale.length ? '运行 npm start，然后在 chrome://extensions 重新加载 TabFerre' : undefined));

  const ticket = readJson(join(extensionDir, 'setup.json'));
  const paired = existsSync(join(homeDir, 'extension.json'));
  const expired = Boolean(ticket?.code && ticket.until && Date.now() >= ticket.until);
  const pairingOk = paired || Boolean(ticket?.code && !expired && ticket.port === port);
  checks.push(check('pairing', pairingOk,
    paired ? '扩展已配对' : ticket ? (expired ? '配对码已过期' : `等待扩展连接（端口 ${ticket.port}）`) : '尚未准备扩展',
    pairingOk ? undefined : '运行 npm start'));

  const resident = residentStatus({ launchd });
  checks.push(check('resident', true,
    resident.supported
      ? (resident.installed ? `常驻服务已安装（${resident.file}）` : '未安装常驻服务，按需启动')
      : '当前平台按需启动'));

  const ok = checks.every(item => item.ok);
  return {
    ok, port, home: homeDir, runtime: runtimeDir, checks,
    ...(!ok && { logTail: tail(join(homeDir, 'daemon.log')) })
  };
}
