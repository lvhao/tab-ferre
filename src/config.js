import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const home = process.env.TAB_FERRE_HOME || join(homedir(), '.tab-ferre');
export const port = Number(process.env.TAB_FERRE_PORT || 17373);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TAB_FERRE_PORT');
export const address = `127.0.0.1:${port}`;
export const base = `http://${address}`;
export const secret = () => randomBytes(32).toString('base64url');
export function equal(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const first = Buffer.from(left), second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
}
export function settings() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const path = join(home, 'keys.json');
  if (!existsSync(path)) {
    const temp = join(home, `.keys-${secret()}`);
    try {
      writeFileSync(temp, JSON.stringify({ client: secret(), viewer: secret(), cli: secret() }), { flag: 'wx', mode: 0o600 });
      try { linkSync(temp, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { rmSync(temp, { force: true }); }
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
