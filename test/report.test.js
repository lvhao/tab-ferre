import assert from 'node:assert/strict';
import test from 'node:test';
import { setupReport, updateReport, doctorReport, uninstallReport } from '../src/report.js';

const mcp = { command: '/opt/node', args: ['/home/u/.tab-ferre/runtime/bin/tab-ferre.js'] };

test('setup report turns the human handoff into a readable next step', () => {
  const text = setupReport({
    ok: true, ready: false, state: 'needs_human', version: '0.1.0',
    runtime: '/home/u/.tab-ferre/runtime',
    extension: { mode: 'unpacked', id: 'a'.repeat(32), connected: false },
    skill: { canonical: '/home/u/.agents/skills/tab-ferre/SKILL.md', installed: [] },
    clients: [{ client: 'claude', label: 'Claude Code', ok: true }],
    next: [{
      actor: 'human', code: 'LOAD_UNPACKED_EXTENSION', url: 'chrome://extensions',
      directory: '/home/u/.tab-ferre/chrome-extension',
      message: 'Load this unpacked extension'
    }],
    mcp
  });
  assert.match(text, /^TabFerre 0\.1\.0 — 安装完成，还需 1 步/);
  assert.match(text, /扩展：开发版（未连接）/);
  assert.match(text, /需要你操作：\n {2}1\. 打开 chrome:\/\/extensions/);
  assert.match(text, /扩展目录：\/home\/u\/\.tab-ferre\/chrome-extension/);
  assert.match(text, /"\/opt\/node" "\/home\/u\/\.tab-ferre\/runtime\/bin\/tab-ferre\.js" doctor/);
  assert.match(text, /Claude Code 已接入/);
  assert.doesNotMatch(text, /已注册/);
  assert.doesNotMatch(text, /"ok": true/);
});

test('a ready setup points at the smoke test instead of a handoff', () => {
  const text = setupReport({
    ready: true, version: '0.1.0', extension: { mode: 'store', connected: true }, clients: [], next: [], mcp
  });
  assert.match(text, /已就绪/);
  assert.match(text, /试用：/);
  assert.match(text, /open https:\/\/example\.org 验证安装 --new-round/);
  assert.doesNotMatch(text, /需要你操作/);
});

test('agent-only work is listed without human steps', () => {
  const text = setupReport({
    version: '0.1.0', state: 'agent_action_required',
    next: [{ actor: 'agent', code: 'HOST_RECONNECTING', message: 'Wait for Chrome to reconnect' }]
  });
  assert.match(text, /待 Agent 处理：/);
  assert.match(text, /Wait for Chrome to reconnect/);
  assert.doesNotMatch(text, /需要你操作/);
});

test('update reports current, updated and deferred states readably', () => {
  assert.match(updateReport({ state: 'current', version: '0.1.0' }), /已是最新版本/);

  const updated = updateReport({
    state: 'updated', version: '0.2.0', previousVersion: '0.1.0',
    next: [{ actor: 'human', code: 'RELOAD_UNPACKED_EXTENSION', message: 'Reload' }]
  });
  assert.match(updated, /0\.1\.0 → 0\.2\.0 — 更新完成/);
  assert.match(updated, /在 chrome:\/\/extensions 重新加载 TabFerre/);

  const store = updateReport({
    state: 'updated', version: '0.3.0', previousVersion: '0.2.0',
    next: [{ actor: 'human', code: 'UPDATE_STORE_EXTENSION', url: 'https://chromewebstore.google.com/detail/abc' }]
  });
  assert.match(store, /更新 TabFerre 扩展/);
  assert.match(store, /协议版本不一致/);

  const deferred = updateReport({ state: 'deferred', version: '0.1.0', available: '0.2.0' });
  assert.match(deferred, /推迟更新到 0\.2\.0/);
  assert.match(deferred, /任务结束后重新运行 update/);
});

test('doctor report shows each check and the fix for a failed one', () => {
  const text = doctorReport({
    ok: false,
    checks: [
      { name: 'node', ok: true, detail: 'Node.js 26.3.0' },
      { name: 'host', ok: false, detail: '本机 host 不可用：Chrome host offline', fix: '打开 Chrome' }
    ]
  });
  assert.match(text, /^TabFerre 自检 — 未通过/);
  assert.match(text, /✓ node  Node\.js 26\.3\.0/);
  assert.match(text, /✗ host  本机 host 不可用：Chrome host offline/);
  assert.match(text, /→ 打开 Chrome/);
  assert.match(doctorReport({ ok: true, checks: [] }), /全部通过/);
});

test('uninstall report lists removed integration and remaining manual steps', () => {
  const text = uninstallReport({
    ok: true, state: 'uninstalled', home: '/home/u/.tab-ferre',
    removed: { nativeHost: ['/home/u/.tab-ferre/native.json'], extension: true, skill: ['/home/u/.agents/skills/tab-ferre'], state: true },
    clients: [{ client: 'cursor', label: 'Cursor', ok: true, removed: true }],
    next: ['Remove TabFerre from chrome://extensions and restart Chrome.']
  });
  assert.match(text, /^TabFerre — 已卸载/);
  assert.match(text, /native host：移除 1 个文件/);
  assert.match(text, /扩展目录：已移除/);
  assert.match(text, /Agent skill：移除 1 个目录/);
  assert.match(text, /本地状态：已移除 \/home\/u\/\.tab-ferre/);
  assert.match(text, /Cursor 已移除/);
  assert.match(text, /chrome:\/\/extensions/);
});
