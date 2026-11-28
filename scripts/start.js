import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { root } from '../src/config.js';

const require = createRequire(import.meta.url);
try {
  for (const dependency of ['ws','yaml','@modelcontextprotocol/sdk/server/index.js']) require.resolve(dependency);
} catch {
  console.log('首次启动：正在按锁文件安装依赖…');
  const install = spawnSync(process.execPath, [process.env.npm_execpath, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit' });
  if (install.status !== 0) process.exit(install.status || 1);
}
// The setup step interrupts in-flight commands before swapping the daemon; say so before it acts.
console.log('正在检查后台服务：有新版本时会中断正在执行的命令并重启。');
process.argv = [process.execPath, join(root, 'bin/tab-ferre.js'), 'setup'];
await import('../bin/tab-ferre.js');
