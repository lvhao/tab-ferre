import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { equal, home, port, root, secret } from './config.js';

export const installedDir = join(home, 'chrome-extension');
const ticketPath = join(installedDir, 'setup.json');
export const extensionFiles = ['worker.js','connection.js','errors.js','managed-tabs.js','native-page.js','policy.js','page.js','options.js','options.css','options.html',
  'icon-16.png','icon-32.png','icon-48.png','icon-128.png'];
function writePrivate(path, bytes) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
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
function readTicket() {
  try { return JSON.parse(readFileSync(ticketPath)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
function clearTicket() {
  const data = readTicket();
  // Keep the connection coordinates for reconnects; only the one-shot enrollment code and its
  // deadline are consumed.
  if (data?.code) {
    const { code, until, ...rest } = data;
    writePrivate(ticketPath, JSON.stringify(rest));
  }
}
export function redeemTicket(origin, code) {
  const data = readTicket();
  if (!data || data.port !== port || data.origin !== origin || !(Date.now() < data.until) || !equal(code, data.code)) return false;
  clearTicket();
  return true;
}
export async function prepareExtension(status) {
  mkdirSync(installedDir, { recursive: true, mode: 0o700 });
  chmodSync(installedDir, 0o700);
  const key = publicKey();
  const id = createHash('sha256').update(key).digest('hex').slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  const origin = `chrome-extension://${id}`, source = join(root, 'extension');
  for (const name of extensionFiles)
    writePrivate(join(installedDir, name), readFileSync(join(source, name)));
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json')));
  writePrivate(join(installedDir, 'manifest.json'), JSON.stringify({ ...manifest, key: key.toString('base64') }, null, 2));
  writePrivate(ticketPath, JSON.stringify({ port, origin, code: secret(), until: Date.now() + 86400000 }));
  if (status.extension) return `后台服务已就绪，扩展已连接，无需重新配对。\n本机扩展目录：${installedDir}\n更新后请在 chrome://extensions 点「重新加载」。`;
  return `后台服务已就绪。请在 chrome://extensions 选择「加载已解压的扩展程序」，加载此目录（若已加载则重新加载）：\n${installedDir}\n加载后自动连接，即可使用 CLI 或 MCP 浏览网页。`;
}
