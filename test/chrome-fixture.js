import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { cdpFixture } from './cdp-fixture.js';
import { i18n } from './i18n-fixture.js';

const page = readFileSync(new URL('../extension/page.js', import.meta.url), 'utf8');
const titleScript = readFileSync(new URL('../extension/title.js', import.meta.url), 'utf8');
export const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
function event() {
  const listeners = [];
  return { addListener(callback) { listeners.push(callback); }, fire(...args) { return listeners.map(callback => callback(...args)); } };
}
function message(bus, msg, sender) {
  return new Promise((resolve, reject) => {
    const results = bus.fire(msg, sender, resolve);
    if (!results.includes(true)) queueMicrotask(() => reject(new Error('No receiver')));
  });
}
export function chromeFixture({ origin = extensionOrigin, downloads = true, frozenSendMessage = false } = {}) {
  let frozenMessageMode = frozenSendMessage;
  const tabs = new Map(), captures = [], focus = [], attached = new Set();
  const commands = [], inputs = [], emulation = [], pdfs = [], groups = [], groupState = new Map(), press = new Map(), badge = [];
  const runtime = { id: new URL(origin).hostname, onMessage: event(), getURL: path => `${origin}/${path}` };
  const local = {}, session = {};
  const downloadCalls = [], downloadQueue = [], downloadItems = new Map(), downloadEvents = event();
  let nextDownload = 100;
  function storage(bag) {
    return { setAccessLevel: async () => {}, get: async () => structuredClone(bag), set: async value => {
      Object.assign(bag, structuredClone(value));
    } };
  }
  function downloadItem(spec) {
    const id = spec.id ?? ++nextDownload;
    let filename = spec.filename;
    if (filename === undefined) {
      let base = 'download';
      try { base = decodeURIComponent(new URL(spec.url).pathname.split('/').pop() || '') || 'download'; } catch {}
      filename = `/tmp/Downloads/${base}`;
    }
    const item = {
      id, url:String(spec.url || ''), filename,
      state:spec.state ?? 'in_progress', bytesReceived:spec.bytesReceived ?? 0,
      totalBytes:spec.totalBytes ?? 1024, mime:spec.mime ?? 'application/octet-stream',
      danger:spec.danger ?? 'safe', paused:spec.paused ?? false, exists:spec.exists ?? true,
      ...(spec.error ? { error:spec.error } : {}),
      // Real click-triggered downloads have no tabId (DownloadItem never exposed one), so the
      // fixture omits it unless a test deliberately injects it to exercise the legacy path.
      ...(spec.tabId !== undefined ? { tabId:spec.tabId } : {}),
      ...(spec.referrer !== undefined ? { referrer:spec.referrer } : {}),
      ...(spec.finalUrl !== undefined ? { finalUrl:spec.finalUrl } : {}),
      ...(spec.incognito !== undefined ? { incognito:spec.incognito } : {})
    };
    if (spec.byExtensionId !== undefined) item.byExtensionId = spec.byExtensionId;
    downloadItems.set(id, item);
    return item;
  }
  // Fake chrome.downloads: API-created items carry byExtensionId, page-created items do not.
  const downloadsApi = downloads ? {
    onCreated: downloadEvents,
    download: async options => {
      downloadCalls.push({ method:'download', args:options });
      const spec = downloadQueue.shift() || {};
      const item = downloadItem({ ...spec, url:options.url,
        filename:spec.filename ?? (options.filename ? `/tmp/Downloads/${options.filename}` : undefined),
        byExtensionId:runtime.id });
      downloadEvents.fire({ ...item });
      return item.id;
    },
    search: async query => {
      downloadCalls.push({ method:'search', args:query });
      const id = query?.id;
      return [...downloadItems.values()]
        .filter(item => id === undefined || item.id === id)
        .map(item => ({ ...item }));
    },
    cancel: async id => {
      downloadCalls.push({ method:'cancel', args:id });
      const item = downloadItems.get(id);
      if (!item) throw new Error('Invalid download id');
      item.state = 'interrupted'; item.paused = false; item.error = 'USER_CANCELED';
    },
    removeFile: async id => {
      downloadCalls.push({ method:'removeFile', args:id });
      const item = downloadItems.get(id);
      if (!item || item.exists === false) throw new Error('File does not exist');
      item.exists = false;
    },
    erase: async query => {
      downloadCalls.push({ method:'erase', args:query });
      downloadItems.delete(query?.id);
    }
  } : undefined;
  const downloadsHandle = {
    items:downloadItems, calls:downloadCalls,
    queue(spec) { downloadQueue.push(spec); return downloadsHandle; },
    create(spec) {
      const item = downloadItem(spec);
      downloadEvents.fire({ ...item });
      return item;
    }
  };
  const chrome = {
    runtime, i18n: i18n('zh_CN'), storage: { local: storage(local), session: storage(session), onChanged: event() },
    ...(downloadsApi ? { downloads:downloadsApi } : {}),
    windows: {
      getLastFocused: async () => ({ id: 1 }),
      get: async id => { if (id !== 1) throw new Error('No such window'); return { id }; },
      update: async (...args) => focus.push(args)
    },
    tabGroups: {
      get: async id => groupState.get(id) || { id, collapsed: false },
      update: async (id, options) => {
        groups.push({ id, ...options });
        groupState.set(id, { ...(groupState.get(id) || { id }), ...options });
      }
    },
    action: {
      setBadgeText: async value => { badge.push({ kind:'text', ...value }); },
      setBadgeBackgroundColor: async value => { badge.push({ kind:'color', ...value }); },
      setTitle: async value => { badge.push({ kind:'title', ...value }); }
    }, alarms: { onAlarm: event(), create: async () => {} },
    permissions: { contains: async () => true, onRemoved: event() },
    tabs: { onRemoved: event(), onUpdated: event(),
      get: async id => { if (!tabs.has(id)) throw new Error('Missing tab'); return tabs.get(id); },
      query: async query => [...tabs.values()].filter(tab =>
        (query?.url === undefined || tab.url === query.url) &&
        (query?.active === undefined || Boolean(tab.active) === query.active)).map(tab => ({ ...tab })),
      create: async options => {
        const tab = { ...options, id: ++next, groupId: -1, status: 'complete', history:[options.url], historyIndex:0 };
        tabs.set(tab.id, tab); return tab;
      },
      group: async ({ tabIds, groupId = ++nextGroup }) => { for (const id of tabIds) tabs.get(id).groupId = groupId; return groupId; },
      ungroup: async tabIds => { for (const id of tabIds) { const tab = tabs.get(id); if (tab) tab.groupId = -1; } },
      update: async (id, options) => {
        const tab = tabs.get(id);
        if (options.active) focus.push(id);
        const previous = tab.url;
        Object.assign(tab, options);
        if (options.url && options.url !== previous) {
          tab.history ||= [previous].filter(Boolean);
          if (previous === 'about:blank') tab.history = [];
          else tab.history = tab.history.slice(0, (tab.historyIndex ?? tab.history.length - 1) + 1);
          tab.history.push(options.url);
          tab.historyIndex = tab.history.length - 1;
        }
        if (options.url) {
          tab.dom?.window.close();
          tab.dom = new JSDOM('<main><h1>Research desk</h1><label>Query<input></label><button>Read</button><p>Unchanged</p></main>', { url: tab.url, runScripts: 'outside-only' });
          const { window } = tab.dom;
          const attachShadow = window.Element.prototype.attachShadow;
          window.Element.prototype.attachShadow = function (options) {
            const shadow = attachShadow.call(this, options);
            if (options.mode === 'closed') tab.shadow = shadow;
            return shadow;
          };
          tab.cdp = cdpFixture(window);
          tab.frozen = false;
          Object.defineProperty(window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
          window.scrollBy = () => {};
          tab.channel = event();
          window.chrome = { runtime: { id: runtime.id, onMessage: tab.channel,
            sendMessage: msg => message(runtime.onMessage, msg, { id: runtime.id, tab, url: tab.url, frameId: 0 }) },
            i18n: i18n('zh_CN') };
          window.document.querySelector('button').onclick = () => { window.document.querySelector('p').textContent = window.document.querySelector('input').value || 'Read'; };
          chrome.tabs.onUpdated.fire(id, { status: 'complete', url: tab.url });
        }
        return tab;
      },
      remove: async id => {
        if (attached.delete(id)) chrome.debugger.onDetach.fire({ tabId:id },'target_closed');
        tabs.get(id)?.dom?.window.close(); tabs.delete(id); chrome.tabs.onRemoved.fire(id);
      },
      sendMessage: async (id, msg) => {
        const tab = tabs.get(id);
        if (tab?.frozen && frozenMessageMode) {
          if (frozenMessageMode === 'reject') throw new Error('Page is frozen');
          return new Promise(() => {});
        }
        return message(tab.channel, msg, { id: runtime.id });
      }
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        const window = tabs.get(target.tabId).dom.window;
        for (const file of files || []) window.eval(file === 'title.js' ? titleScript : page);
      }
    },
    debugger: { onDetach: event(), onEvent: event(),
      attach: async ({ tabId }) => {
        if (attached.has(tabId)) throw new Error('Debugger already attached');
        attached.add(tabId);
      },
      detach: async ({ tabId }) => {
        if (!attached.delete(tabId)) throw new Error('Debugger not attached');
        chrome.debugger.onDetach.fire({ tabId },'canceled_by_user');
      },
      sendCommand: async ({ tabId }, method, args) => {
        if (!attached.has(tabId)) throw new Error('Debugger not attached');
        commands.push({ tabId, method, args });
        const tab = tabs.get(tabId);
        if (method === 'Page.captureScreenshot') {
          captures.push(tabId);
          const format = args?.format || 'jpeg';
          if (format === 'png') return { data:'iVBORw0KGgo=' };
          // A real page produces a different JPEG each time; keep frames distinct so recording
          // dedupe and replay timing behave as they do against Chrome.
          return { data:Buffer.concat([Buffer.from([0xff,0xd8,0xff]),Buffer.from(String(captures.length))]).toString('base64') };
        }
        if (method === 'Page.printToPDF') {
          pdfs.push({ tabId, args });
          return { data:'JVBERi0xLjQ=' };
        }
        if (method === 'Page.getLayoutMetrics') return {
          contentSize:{ x:0, y:0, width:1024, height:2048 }, cssContentSize:{ x:0, y:0, width:1024, height:2048 }
        };
        if (method === 'Page.getNavigationHistory') return {
          currentIndex:tab.historyIndex ?? tab.history.length - 1,
          entries:tab.history.map((url, index) => ({ id:index + 1, url, title:'' }))
        };
        if (method === 'Page.navigateToHistoryEntry') {
          const history = tab.history.slice();
          const url = tab.history[Number(args.entryId) - 1];
          await chrome.tabs.update(tabId, { url });
          tab.history = history;
          tab.historyIndex = Number(args.entryId) - 1;
          return {};
        }
        if (method === 'Page.navigate') {
          await chrome.tabs.update(tabId, { url: args.url });
          return { frameId: 'root' };
        }
        if (method === 'Page.reload') {
          await chrome.tabs.update(tabId, { url:tab.url });
          return {};
        }
        if (method === 'Page.handleJavaScriptDialog') {
          chrome.debugger.onEvent.fire({ tabId }, 'Page.javascriptDialogClosed', {
            result:Boolean(args.accept), userInput:args.promptText || ''
          });
          return {};
        }
        if (method.startsWith('Input.')) {
          inputs.push({ tabId, method, args });
          // Mirror Chrome closely enough for assertions: a press/release at the same point is
          // a click, while a drag releases somewhere else and must not click the target.
          const pressed = press.get(tabId);
          if (method === 'Input.dispatchMouseEvent' && args.type === 'mousePressed')
            press.set(tabId, { x:args.x, y:args.y, button:args.button });
          if (method === 'Input.dispatchMouseEvent' && args.type === 'mouseReleased') {
            if (pressed && pressed.button === args.button && pressed.x === args.x && pressed.y === args.y)
              tab.dom?.window.document.elementFromPoint(args.x, args.y)?.click?.();
            press.delete(tabId);
          }
          return {};
        }
        if (method.startsWith('Emulation.') || method.startsWith('Network.')) {
          emulation.push({ tabId, method, args });
          return {};
        }
        if (method === 'Page.setWebLifecycleState') {
          emulation.push({ tabId, method, args });
          tab.frozen = args?.state === 'frozen';
          return {};
        }
        if (['Page.enable','Runtime.enable','Log.enable','Network.enable'].includes(method)) return {};
        return tab.cdp.send(method, args);
      } }
  };
  let next = 20, nextGroup = 14;
  return { chrome, captures, focus, tabs, attached, commands, inputs, emulation, pdfs, groups, badge, downloads:downloadsHandle,
    setFrozenSendMessage(mode) { frozenMessageMode = mode; },
    async close() {
      for (const tab of tabs.values()) tab.cdp?.resumeAction?.();
      for (const tab of tabs.values()) tab.dom?.window.close();
    } };
}
