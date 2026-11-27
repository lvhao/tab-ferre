async function refresh() {
  const el = document.getElementById('state');
  try {
    const state = await chrome.runtime.sendMessage({ type: 'status' });
    el.textContent = state.connected ? '已连接本机服务' : state.hint || '使用 CLI 或 MCP 时会自动连接。';
  } catch {
    el.textContent = '请关闭面板后重新打开；更新后请重新加载扩展。';
  }
}
refresh();
setInterval(refresh, 3000);
