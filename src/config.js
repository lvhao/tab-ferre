import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeExclusive } from './files.js';

export const root = fileURLToPath(new URL('../', import.meta.url));
const packageInfo = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
export const packageName = packageInfo.name;
export const packageVersion = packageInfo.version;
export const protocolVersion = packageInfo.tabFerre.protocol;
// The protocol a released 0.2.0 host speaks. The 0.3.0 installer uses it for one maintenance
// round-trip during the cross-protocol upgrade; no other caller may send it, and 0.4.0 removes
// the fallback together with this constant.
export const legacyProtocolVersion = 1;
export const home = process.env.TAB_FERRE_HOME || join(homedir(), '.tab-ferre');
export const nativeHostName = 'com.tabferre.host';
export const nativeMarkerPath = join(home, 'native.json');
// Chrome hands native messaging hosts a stdio channel; the CLI and MCP clients attach over this
// user-only socket.
export const hostSocketPath = process.env.TAB_FERRE_HOST_SOCKET || (process.platform === 'win32'
  ? `\\\\.\\pipe\\tab-ferre-${createHash('sha256').update(home).digest('hex').slice(0, 16)}`
  : join(home, 'host.sock'));
export const secret = () => randomBytes(32).toString('base64url');
export { fail } from './errors.js';

export function settings() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // Windows does not implement POSIX directory modes; chmod there only toggles
  // the read-only bit and is not needed for a per-user state directory.
  if (process.platform !== 'win32') chmodSync(home, 0o700);
  const path = join(home, 'keys.json');
  if (!existsSync(path)) writeExclusive(path, JSON.stringify({ cli: secret() }));
  return JSON.parse(readFileSync(path, 'utf8'));
}
