// Human-facing summaries for installer commands. Agents pass --json and read the
// structured result; these strings are for people running `npm run setup` or the CLI
// by hand. Keep them short: what changed, then the one step the person must do.

const mode = extension => extension?.mode === 'store' ? '商店版' : '开发版';

const handlers = {
  LOAD_UNPACKED_EXTENSION: item => {
    const browser = item.browser;
    if (!browser) return [
      '打开 chrome://extensions，开启右上角「开发者模式」，加载 TabFerre；已经加载过就点「重新加载」。',
      ...(item.directory ? [`扩展目录：${item.directory}`] : [])
    ];
    const lines = [browser.opened ? '已在 Chrome 打开 chrome://extensions。' : '打开 chrome://extensions。'];
    if (browser.developerMode?.changed) lines.push('已自动开启开发者模式。');
    else if (browser.developerMode?.reason === 'CHROME_RUNNING') lines.push('Chrome 正在运行，开发者模式请手动开启。');
    else lines.push('未能自动开启开发者模式，请手动开启。');
    if (browser.copied) lines.push('扩展目录已复制到剪贴板。');
    lines.push('点「加载已解压的扩展程序」，按 ⌘⇧G / Ctrl+L 粘贴路径并选中目录；已经加载过就点「重新加载」。');
    if (item.directory) lines.push(`扩展目录：${item.directory}`);
    return lines;
  },
  INSTALL_STORE_EXTENSION: item => [
    item.url ? `打开 ${item.url}，点击「添加到 Chrome」并确认权限。` : '在 Chrome 应用商店安装 TabFerre 扩展。'
  ],
  RELOAD_UNPACKED_EXTENSION: () => ['在 chrome://extensions 重新加载 TabFerre，让更新的扩展文件生效。'],
  UPDATE_STORE_EXTENSION: item => [
    item.url ? `打开 ${item.url}，更新 TabFerre 扩展（或在 chrome://extensions 点「更新」）。` : '在 Chrome 应用商店更新 TabFerre 扩展。',
    '扩展与本地程序的协议版本不一致，必须更新扩展后才能继续。'
  ],
  HOST_RECONNECTING: () => ['等待 Chrome 重新连接本机服务，然后重新运行 setup 或 doctor 确认。']
};

function summary(result) {
  const lines = [];
  if (result.extension)
    lines.push(`扩展：${mode(result.extension)}（${result.extension.connected ? '已连接' : '未连接'}）`);
  if (result.runtime) lines.push(`运行时：${result.runtime}`);
  if (result.skill?.canonical) lines.push(`Skill：${result.skill.canonical}`);
  const clients = result.clients || [];
  if (clients.length)
    lines.push(`客户端：${clients.map(item =>
      `${item.label || item.client} ${item.ok ? '已接入' : '未接入'}`).join('，')}`);
  return lines;
}

function pending(next = []) {
  const lines = [];
  const human = next.filter(item => item.actor === 'human');
  const agent = next.filter(item => item.actor !== 'human');
  if (human.length) {
    lines.push('需要你操作：');
    human.forEach((item, index) => {
      const [first, ...rest] = (handlers[item.code] || (() => [item.message || item.code]))(item);
      lines.push(`  ${index + 1}. ${first}`);
      rest.forEach(text => lines.push(`     ${text}`));
    });
  }
  if (agent.length) {
    if (human.length) lines.push('');
    lines.push('待 Agent 处理：');
    agent.forEach(item => lines.push(`  - ${item.message || item.code}`));
  }
  return lines;
}

const command = result => result.mcp ? `"${result.mcp.command}" "${result.mcp.args[0]}"` : null;

export function setupReport(result) {
  const next = result.next || [];
  const human = next.filter(item => item.actor === 'human').length;
  const heading = result.ready ? '已就绪' : human ? `安装完成，还需 ${human} 步` : '安装完成，还有待处理项';
  const lines = [`TabFerre ${result.version} — ${heading}`, '', ...summary(result)];
  const todo = pending(next);
  if (todo.length) lines.push('', ...todo);
  const cli = command(result);
  if (result.ready && cli) lines.push('', '试用：', `  ${cli} open https://example.org 验证安装 --new-round`);
  else if (cli && human) lines.push('', '完成后确认：', `  ${cli} doctor`);
  return lines.join('\n');
}

export function updateReport(result) {
  const lines = [];
  if (result.state === 'updated') lines.push(`TabFerre ${result.previousVersion} → ${result.version} — 更新完成`);
  else if (result.state === 'current') lines.push(`TabFerre ${result.version} — 已是最新版本`);
  else if (result.state === 'deferred') lines.push(`TabFerre ${result.version} — 有浏览器任务正在进行，已推迟更新到 ${result.available}`);
  else if (result.state === 'previous_failure') lines.push(`TabFerre ${result.version} — ${result.failedVersion} 上次更新失败，稍后重试`);
  else lines.push(`TabFerre ${result.version} — 更新完成`);
  const todo = pending(result.next || []);
  if (todo.length) lines.push('', ...todo);
  if (result.state === 'deferred') lines.push('', '任务结束后重新运行 update，或等待自动更新重试。');
  return lines.join('\n');
}

export function doctorReport(result) {
  const checks = result.checks || [];
  const width = Math.max(0, ...checks.map(item => item.name.length));
  const lines = [`TabFerre 自检 — ${result.ok ? '全部通过' : '未通过'}`, ''];
  checks.forEach(item => {
    lines.push(`  ${item.ok ? '✓' : '✗'} ${item.name.padEnd(width)}  ${item.detail}`);
    if (!item.ok && item.fix) lines.push(`    ${' '.repeat(width)}  → ${item.fix}`);
  });
  if (result.logTail) lines.push('', '最近的 host 日志：', result.logTail);
  return lines.join('\n');
}

export function uninstallReport(result) {
  const lines = ['TabFerre — 已卸载', ''];
  if (result.removed?.nativeHost?.length) lines.push(`native host：移除 ${result.removed.nativeHost.length} 个文件`);
  if (result.removed?.registry?.length) lines.push(`native host 注册表：移除 ${result.removed.registry.length} 项`);
  if (result.removed?.extension) lines.push('扩展目录：已移除');
  if (result.removed?.skill?.length) lines.push(`Agent skill：移除 ${result.removed.skill.length} 个目录`);
  if (result.removed?.state) lines.push(`本地状态：已移除 ${result.home}`);
  else if (result.keepState) lines.push(`本地状态：保留 ${result.home}`);
  const clients = result.clients || [];
  if (clients.length) lines.push(`客户端：${clients.map(item =>
    `${item.label || item.client || 'client'} ${item.ok ? (item.removed ? '已移除' : '未注册') : '需手动处理'}`).join('，')}`);
  const todo = result.next || [];
  if (todo.length) lines.push('', '还需要你操作：', ...todo.map((item, index) => `  ${index + 1}. ${item}`));
  return lines.join('\n');
}
