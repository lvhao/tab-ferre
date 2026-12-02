import { ManagedTabs } from '../extension/managed-tabs.js';
import { chromeFixture } from './chrome-fixture.js';

// Protocol/DOM integration fixture. It models the page's two asynchronous XHR responses, not
// Chrome's isTrusted bit; the separately served browser fixture verifies that in real Chrome.
export async function collectionFixture(context, { count = 5, delay = 20, failAt, failure = 'HTTP_461', networkAvailable = true } = {}) {
  const host = chromeFixture(), events = [], state = { clicks: [], requests: [], active: 0, maxActive: 0, responses: new Map() };
  const tabs = new ManagedTabs(host.chrome, { connected: () => true, notify: event => events.push(event) });
  await tabs.execute('collection', 'open', { url: 'https://fixture.test/' });
  const tab = [...host.tabs.values()][0], win = tab.dom.window;
  const main = win.document.querySelector('main');
  main.innerHTML = `<section aria-label="Notes">${Array.from({ length: count }, (_, index) => `<button class="note" data-id="${index + 1}">Note ${index + 1}</button>`).join('')}</section><article id="detail" hidden><h2></h2><p id="paragraph"></p><section id="comments"></section></article>`;
  const detail = win.document.querySelector('#detail');
  const timers = new Set();
  const send = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    if (method === 'Network.enable' && !networkAvailable) throw new Error('Network domain disabled in fixture');
    if (method === 'Network.getResponseBody') return { body: JSON.stringify(state.responses.get(args.requestId)) };
    if (method === 'Page.navigateToHistoryEntry') {
      host.commands.push({ tabId: target.tabId, method, args });
      detail.hidden = true;
      detail.querySelector('h2').textContent = '';
      detail.querySelector('p').textContent = '';
      detail.querySelector('#comments').textContent = '';
      state.active = 0;
      tab.historyIndex = Number(args.entryId) - 1;
      tab.url = tab.history[tab.historyIndex];
      win.history.replaceState({}, '', tab.url);
      return {};
    }
    return send(target, method, args);
  };
  const emit = (method, params) => host.chrome.debugger.onEvent.fire({ tabId: tab.id }, method, params);
  for (const button of main.querySelectorAll('.note')) button.onclick = () => {
    const id = Number(button.dataset.id);
    state.clicks.push(id);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    detail.hidden = false;
    const url = `https://fixture.test/note/${id}`;
    tab.history = tab.history.slice(0, tab.historyIndex + 1);
    tab.history.push(url);
    tab.historyIndex++;
    tab.url = url;
    win.history.pushState({}, '', url);
    for (const [offset, kind] of ['detail', 'comments'].entries()) {
      const requestId = `${id}-${kind}`, url = `https://fixture.test/api/${kind}?id=${id}`;
      state.requests.push({ id, kind, url });
      emit('Network.requestWillBeSent', { requestId, type: 'XHR', request: { url, method: 'GET' } });
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (id === failAt) {
          if (failure === 'HTTP_461') {
            emit('Network.responseReceived', { requestId, response: { url, status: 461, mimeType: 'application/json' } });
            return;
          }
          if (failure === 'CAPTCHA' || failure === 'SLIDER') {
            const captcha = win.document.createElement('div');
            captcha.className = failure === 'SLIDER' ? 'slider-verify' : 'captcha-panel';
            captcha.textContent = failure === 'SLIDER' ? '请按住滑块，拖动滑块完成' : '请完成安全验证';
            main.append(captcha);
          } else main.append('访问频繁，请稍后再试');
          return;
        }
        const body = kind === 'detail' ? { id, title: `Title ${id}`, paragraph: `First paragraph ${id}: loaded content` } : { id, comments: [`Comment ${id}: first-page reply`] };
        state.responses.set(requestId, body);
        if (kind === 'detail') {
          detail.querySelector('h2').textContent = body.title;
          detail.querySelector('p').textContent = body.paragraph;
        } else detail.querySelector('#comments').textContent = body.comments.join(' ');
        emit('Network.responseReceived', { requestId, response: { url, status: 200, mimeType: 'application/json' } });
        emit('Network.loadingFinished', { requestId });
      }, typeof delay === 'function' ? delay(id, kind) : delay + offset * 10);
      timers.add(timer);
    }
  };
  context.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    await tabs.handoffAll();
    await host.close();
  });
  const snapshot = await tabs.execute('collection', 'snapshot', { frames: 'top', interactive: true });
  const refs = snapshot.nodes.filter(node => node.role === 'button' && /^Note /.test(node.name)).map(node => node.ref);
  return { tabs, host, tab, win, state, events, refs };
}

export const collectionSteps = [
  { action: 'click' },
  { action: 'wait', args: { condition: 'network', expect: [{ match: '/api/detail', count: 1 }, { match: '/api/comments', count: 1 }], timeout: 2000 } },
  { action: 'capture', args: { match: ['/api/detail', '/api/comments'], max: 2 } },
  { action: 'get', args: { kind: 'text', selector: '#detail', maxChars: 200 } },
  { action: 'back' }
];
