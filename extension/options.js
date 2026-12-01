const message = (key, fallback) => {
  try { return chrome.i18n?.getMessage(key) || fallback; } catch { return fallback; }
};

const state = document.getElementById('state');
const intro = document.getElementById('intro');
if (intro) intro.textContent = message('optionsIntro', intro.textContent);
try { document.documentElement.lang = chrome.i18n?.getUILanguage?.() || 'en'; } catch {}

async function refresh() {
  try {
    const value = await chrome.runtime.sendMessage({ type: 'status' });
    state.textContent = value.connected
      ? message('optionsConnected', 'Connected to the local service')
      : value.hint || message('optionsDisconnected', 'Connecting when you use the CLI or MCP.');
  } catch {
    state.textContent = message('optionsReload', 'Close and reopen this panel; reload the extension after an update.');
  }
}
refresh();
setInterval(refresh, 3000);
