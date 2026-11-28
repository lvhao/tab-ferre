import { NativePage } from './native-page.js';
import { codes, TabError, codeFor } from './errors.js';
import { isHighRisk } from './policy.js';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const timeout = (milliseconds, value) => new Promise(resolve => {
  const timer = setTimeout(resolve, milliseconds, value);
  timer?.unref?.();
});
// While a human drags a tab, Chrome rejects tab-strip edits with "Tabs cannot be edited
// right now (user may be dragging a tab)" until the drag ends. The lock is momentary, so
// ride it out with brief retries instead of failing the command and orphaning the session.
const dragLock = /dragging a tab/i;
async function editTabs(work, attempts = 20) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await work(); }
    catch (error) {
      if (attempt === attempts || !dragLock.test(error?.message ?? '')) throw error;
      await sleep(100);
    }
  }
}
const text = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 2_000);
export const elementActions = new Set(['click','tap','dblclick','type','hover','focus','check','uncheck','drag','scrollintoview','fill','select']);
const commandTimeouts = { normal:10_000, heavy:18_000, wait:14_000, input:2_500 };
const heavyCommands = new Set(['open','snapshot','screenshot','pdf']);
const textCommands = new Set(['type','fill','keyboard']);
const limitFor = (action, timeouts, args) => {
  // Per-key typing spends real time between characters; size the deadline to the text so
  // long inputs do not look like a wedged tab.
  if (textCommands.has(action) && typeof args?.text === 'string')
    return timeouts.normal + Math.min(20_000, [...args.text].length * 40);
  return action === 'wait' ? timeouts.wait
    : heavyCommands.has(action) ? timeouts.heavy : timeouts.normal;
};
const keyNames = {
  Enter:{ key:'Enter', code:'Enter', keyCode:13 }, Tab:{ key:'Tab', code:'Tab', keyCode:9 },
  Escape:{ key:'Escape', code:'Escape', keyCode:27 }, Backspace:{ key:'Backspace', code:'Backspace', keyCode:8 },
  Delete:{ key:'Delete', code:'Delete', keyCode:46 }, Home:{ key:'Home', code:'Home', keyCode:36 },
  End:{ key:'End', code:'End', keyCode:35 }, PageUp:{ key:'PageUp', code:'PageUp', keyCode:33 },
  PageDown:{ key:'PageDown', code:'PageDown', keyCode:34 }, ArrowLeft:{ key:'ArrowLeft', code:'ArrowLeft', keyCode:37 },
  ArrowUp:{ key:'ArrowUp', code:'ArrowUp', keyCode:38 }, ArrowRight:{ key:'ArrowRight', code:'ArrowRight', keyCode:39 },
  ArrowDown:{ key:'ArrowDown', code:'ArrowDown', keyCode:40 }, Space:{ key:' ', code:'Space', keyCode:32, text:' ' }
};
const modifierBits = { Alt:1, Control:2, Meta:4, Shift:8 };
// Punctuation carries the US-layout key code; charCodeAt would report the character code
// instead and make a period look like Delete to page listeners.
for (const [character, [code, keyCode, modifiers]] of Object.entries({
  '.':['Period',190], ',':['Comma',188], '/':['Slash',191], ';':['Semicolon',186], "'":['Quote',222],
  '[':['BracketLeft',219], ']':['BracketRight',221], '\\':['Backslash',220], '-':['Minus',189], '=':['Equal',187],
  '`':['Backquote',192],
  '!':['Digit1',49,8], '@':['Digit2',50,8], '#':['Digit3',51,8], '$':['Digit4',52,8], '%':['Digit5',53,8],
  '^':['Digit6',54,8], '&':['Digit7',55,8], '*':['Digit8',56,8], '(':['Digit9',57,8], ')':['Digit0',48,8],
  '_':['Minus',189,8], '+':['Equal',187,8], '{':['BracketLeft',219,8], '}':['BracketRight',221,8],
  '|':['Backslash',220,8], ':':['Semicolon',186,8], '"':['Quote',222,8], '<':['Comma',188,8],
  '>':['Period',190,8], '?':['Slash',191,8], '~':['Backquote',192,8]
})) keyNames[character] = { key:character, code, keyCode, ...(modifiers && { modifiers }) };
const devices = {
  'iPhone 14': { width:390, height:844, scale:3, mobile:true,
    userAgent:`${'Mozilla'}/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1` },
  'iPhone 15 Pro': { width:393, height:852, scale:3, mobile:true,
    userAgent:`${'Mozilla'}/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1` },
  'Pixel 7': { width:412, height:915, scale:2.625, mobile:true,
    userAgent:`${'Mozilla'}/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36` }
};
function keyData(input) {
  const parts = String(input || '').split('+').filter(Boolean);
  const name = parts.at(-1) || '';
  const modifiers = parts.slice(0, -1).reduce((value, item) => value | (modifierBits[item] || 0), 0);
  const known = keyNames[name] || (/^[a-zA-Z0-9]$/.test(name) ? {
    key:name, code:/[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : `Digit${name}`, keyCode:name.toUpperCase().charCodeAt(0)
  } : null);
  if (!known) throw new TabError(codes.UNSUPPORTED_KEY, `Unsupported key: ${name}`);
  return { ...known, modifiers: modifiers | (known.modifiers || 0) };
}
function mouseButton(button = 'left') {
  if (!['left','right','middle','back','forward'].includes(button)) throw new Error('Invalid mouse button');
  return button;
}
function finite(value, name) {
  if (!Number.isFinite(value)) throw new Error(`Invalid ${name}`);
  return value;
}
function publicSettings(settings = {}) {
  const copy = structuredClone(settings);
  if (copy.headers && typeof copy.headers === 'object') {
    for (const key of Object.keys(copy.headers))
      if (/^authorization$/i.test(key)) copy.headers[key] = '[redacted]';
  }
  return copy;
}

export class ManagedTabs {
  #chrome;
  #connection;
  #timeouts;
  #sessions = new Map();
  #queues = new Map();
  #saving = Promise.resolve();
  #ready;

  constructor(chrome, connection, { timeouts } = {}) {
    this.#chrome = chrome;
    this.#connection = connection;
    this.#timeouts = { ...commandTimeouts, ...timeouts };
    this.#ready = this.#restore();
    chrome.tabs.onUpdated.addListener((tab, change) => {
      if (change.status === 'complete' || (change.url && change.url !== 'about:blank')) this.#owned(tab, async entry => {
        const current = await chrome.tabs.get(tab);
        if (current.url === 'about:blank' && current.pendingUrl) return;
        if (new URL(current.url).origin !== entry.origin && current.url !== 'about:blank') {
          if (entry.mode === 'agent') await this.#setMode(entry, 'human');
        } else if (current.status === 'complete') await this.#install(entry);
      });
    });
    chrome.tabs.onRemoved.addListener(tab => this.#owned(tab, async entry => {
      this.#forget(entry);
      entry.mode = 'closed';
      this.#notify(entry);
      await this.#save();
    }));
    chrome.debugger.onDetach.addListener(({ tabId }) => {
      const entry = [...this.#sessions.values()].find(item => item.tab === tabId);
      if (!entry?.attached) return;
      entry.attached = false;
      entry.page = undefined;
      entry.mode = 'human';
      this.#owned(tabId, item => this.#setMode(item, 'human'));
    });
    chrome.debugger.onEvent?.addListener(({ tabId }, method, params = {}) => {
      const entry = [...this.#sessions.values()].find(item => item.tab === tabId);
      if (!entry) return;
      if (method === 'Page.javascriptDialogOpening') {
        entry.dialog = {
          type:text(params.type), message:text(params.message), defaultPrompt:text(params.defaultPrompt), url:text(params.url)
        };
      } else if (method === 'Page.javascriptDialogClosed') {
        entry.dialog = null;
      } else if (method === 'Runtime.consoleAPICalled') {
        entry.console ||= [];
        entry.console.push({
          at:Date.now(), type:text(params.type),
          args:(params.args || []).slice(0, 20).map(item => text(item.value ?? item.description ?? item.type))
        });
        entry.console = entry.console.slice(-1_000);
      } else if (method === 'Runtime.exceptionThrown') {
        const details = params.exceptionDetails || {};
        entry.errors ||= [];
        entry.errors.push({
          at:Date.now(), text:text(details.exception?.description || details.text),
          url:text(details.url), line:details.lineNumber, column:details.columnNumber
        });
        entry.errors = entry.errors.slice(-1_000);
      } else if (method === 'Log.entryAdded') {
        const item = params.entry || {};
        const level = String(item.level || '').toLowerCase();
        const target = level === 'error' ? 'errors' : 'console';
        entry[target] ||= [];
        entry[target].push({
          at:Date.now(), type:text(item.source || level),
          args:[text(item.text)], url:text(item.url)
        });
        entry[target] = entry[target].slice(-1_000);
      } else if (method === 'Network.requestWillBeSent') {
        entry.inflight ||= new Map();
        entry.inflight.set(params.requestId, Date.now());
        entry.lastNetworkAt = Date.now();
      } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        entry.inflight ||= new Map();
        entry.inflight.delete(params.requestId);
        entry.lastNetworkAt = Date.now();
      }
      if (method === 'Page.javascriptDialogOpening' &&
          ['alert', 'beforeunload'].includes(params.type)) {
        this.#chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept:true }).catch(() => {});
      }
    });
    chrome.permissions.onRemoved.addListener(() => {
      for (const entry of this.#sessions.values()) this.#owned(entry.tab, async item => {
        try { await this.#allowed(item.origin); } catch { await this.#setMode(item, 'human'); }
      });
    });
  }
  async inventory() {
    await this.#ready;
    return [...this.#sessions.values()].map(({ id, mode }) => ({ id, mode }));
  }
  async execute(id, action, args = {}) {
    await this.#ready;
    return this.#serial(id, async () => {
      if (!this.#connection.connected()) throw new TabError(codes.DAEMON_OFFLINE, 'Daemon is offline');
      try { return await this.#deadline(this.#run(id, action, args), action, args); }
      catch (error) {
        if (typeof error?.code === 'string' && error.code) throw error;
        throw new TabError(codeFor(error), error?.message ?? String(error), error);
      }
    });
  }
  #deadline(work, action, args) {
    const milliseconds = limitFor(action, this.#timeouts, args);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new TabError(codes.COMMAND_TIMEOUT, `${action} timed out inside the extension; the tab may be unresponsive`));
      }, milliseconds);
      timer?.unref?.();
      work.then(
        value => { clearTimeout(timer); resolve(value); },
        error => { clearTimeout(timer); reject(error); }
      );
    });
  }
  async switchControl(message, sender) {
    await this.#ready;
    const entry = this.#sessions.get(message.session);
    if (sender.id !== this.#chrome.runtime.id || message.type !== 'switch' || !entry ||
        entry.tab !== sender.tab?.id || sender.frameId !== 0 || new URL(sender.url).origin !== entry.origin)
      throw new Error('Not a managed tab');
    return this.#serial(entry.id, () => {
      if (this.#sessions.get(entry.id) !== entry) throw new Error('Not a managed tab');
      if (entry.mode !== message.expected) throw new Error('Control changed; try again');
      return this.#deadline(this.#setMode(entry, entry.mode === 'agent' ? 'human' : 'agent'), 'switch');
    });
  }
  async handoffAll() {
    await this.#ready;
    await Promise.allSettled([...this.#queues.values()]);
    await Promise.allSettled([...this.#sessions.values()].map(entry =>
      this.#serial(entry.id, () => this.#sessions.has(entry.id) &&
        this.#deadline(this.#setMode(entry, 'human'), 'handoff'))));
  }
  async #restore() {
    const chrome = this.#chrome;
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    const { bindings = [] } = await chrome.storage.session.get('bindings');
    for (const entry of bindings) {
      try {
        await chrome.tabs.get(entry.tab);
        entry.mode = 'human';
        entry.keepLive = Boolean(entry.keepLive);
        entry.dialog = null;
        entry.console = [];
        entry.errors = [];
        entry.settings = {};
        this.#sessions.set(entry.id, entry);
        await this.#message(entry, 'control', { mode: 'human', announce:false }).catch(() => {});
      } catch {}
    }
  }
  #save() {
    const bindings = [...this.#sessions.values()].map(({ id, tab, origin, mode, group, groupKey, keepLive }) =>
      ({ id, tab, origin, mode, group, groupKey, keepLive:Boolean(keepLive) }));
    this.#saving = this.#saving.catch(() => {}).then(() => this.#chrome.storage.session.set({ bindings }));
    return this.#saving;
  }
  #serial(id, work) {
    const task = (this.#queues.get(id) || Promise.resolve()).catch(() => {}).then(work);
    this.#queues.set(id, task);
    const cleanup = () => { if (this.#queues.get(id) === task) this.#queues.delete(id); };
    task.then(cleanup, cleanup);
    return task;
  }
  #owned(tab, work) {
    this.#ready.then(() => {
      const entry = [...this.#sessions.values()].find(item => item.tab === tab);
      if (entry) return this.#serial(entry.id, () =>
        this.#sessions.has(entry.id) && this.#deadline(work(entry), 'event'));
    }).catch(() => {});
  }
  #notify(entry) { this.#connection.notify({ type: 'event', session: entry.id, mode: entry.mode }); }
  #forget(entry) {
    entry.page = undefined;
    entry.attached = false;
    entry.dialog = null;
    entry.console = [];
    entry.errors = [];
    entry.settings = {};
    this.#sessions.delete(entry.id);
  }
  async #allowed(origin) {
    const { config } = await this.#chrome.storage.local.get('config');
    const url = new URL(origin);
    if (origin === `http://127.0.0.1:${config?.port}`) throw new TabError(codes.INVALID_REQUEST, 'The TabFerre service URL cannot be a sandbox tab');
    if (!await this.#chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] }))
      throw new TabError(codes.PERMISSION_REQUIRED, '请在 Chrome 的扩展详情中将「网站访问权限」设为「在所有网站上」，然后重试。');
  }
  async #scope(entry) {
    await this.#allowed(entry.origin);
    const tab = await this.#chrome.tabs.get(entry.tab);
    if (tab.pendingUrl || !tab.url || tab.url === 'about:blank') throw new TabError(codes.DOCUMENT_LOADING, 'Document loading; request a fresh snapshot');
    if (new URL(tab.url).origin !== entry.origin) throw new TabError(codes.ORIGIN_MISMATCH, 'Tab left its session origin; human intervention required');
    return tab;
  }
  async #message(entry, action, args = {}) {
    const result = await this.#chrome.tabs.sendMessage(entry.tab,
      { type: 'page', origin: entry.origin, session: entry.id, action, args }, { frameId: 0 });
    if (!result || result.error) throw new Error(result?.error || 'No response from page');
    return result.value;
  }
  async #install(entry, announce = false) {
    await this.#scope(entry);
    await this.#chrome.scripting.executeScript({ target: { tabId: entry.tab }, files: ['page.js'], injectImmediately: true });
    const result = await this.#message(entry, 'control', { mode: entry.mode, announce });
    if (entry.mode === 'agent' && entry.attached) {
      await this.#applyKeepLive(entry);
      await this.#applySettings(entry);
    }
    return result;
  }
  async #detach(entry) {
    entry.page = undefined;
    entry.diagnostics = false;
    if (!entry.attached) return;
    entry.attached = false;
    try { await this.#chrome.debugger.detach({ tabId: entry.tab }); } catch {}
  }
  // Runtime.enable is an observable side channel: console serialization can be detected from
  // the page. Keep it off during ordinary browsing and turn it on only when diagnostics are
  // requested; messages logged before that point are not replayed.
  async #diagnostics(entry) {
    if (!entry.attached) await this.#page(entry);
    if (entry.diagnostics) return;
    entry.diagnostics = true;
    await Promise.allSettled([
      this.#send(entry, 'Runtime.enable'),
      this.#send(entry, 'Log.enable')
    ]);
  }
  async #page(entry) {
    const target = { tabId: entry.tab };
    if (!entry.attached) {
      await this.#chrome.debugger.attach(target, '1.3');
      entry.attached = true;
      await Promise.allSettled([
        this.#chrome.debugger.sendCommand(target, 'Page.enable'),
        this.#chrome.debugger.sendCommand(target, 'Network.enable')
      ]);
      await this.#applyKeepLive(entry);
      await this.#applySettings(entry);
    }
    entry.page ||= new NativePage(
      (method, args = {}) => this.#chrome.debugger.sendCommand(target, method, args),
      identity => this.#verify(entry, identity),
      entry.origin,
      { inputMs: this.#timeouts.input }
    );
    return entry.page;
  }
  async #send(entry, method, args = {}) {
    return this.#chrome.debugger.sendCommand({ tabId:entry.tab }, method, args);
  }
  // A native input dispatch can wait on a renderer that never acknowledges it. Bound each
  // event so one stalled pointer or key does not consume the whole command deadline.
  #input(entry, method, args, timeoutMs = this.#timeouts.input) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new TabError(codes.COMMAND_TIMEOUT,
        `${method.replace(/^Input\./, '')} stalled; the tab is not processing input`)), timeoutMs);
      timer?.unref?.();
      this.#send(entry, method, args).then(
        value => { clearTimeout(timer); resolve(value); },
        error => { clearTimeout(timer); reject(error); }
      );
    });
  }
  // page.js cancels trusted input while the agent owns the page so a human cannot interfere.
  // Commands that inject native input open a short window so their own events get through.
  async #withInput(entry, work) {
    await this.#message(entry, 'input-start', { ms: 60_000 }).catch(() => {});
    try { return await work(); }
    finally { await this.#message(entry, 'input-end').catch(() => {}); }
  }
  // Managed tabs are background tabs. Chrome holds native input for seconds, and can hold a
  // wheel until the command deadline, when the renderer is not treated as focused. Focus
  // emulation makes input flow at foreground speed without stealing the user's focus.
  async #applyKeepLive(entry) {
    if (!entry.attached) return;
    await this.#send(entry, 'Emulation.setFocusEmulationEnabled', { enabled:true }).catch(() => {});
    if (entry.keepLive) await this.#send(entry, 'Page.setWebLifecycleState', { state:'active' }).catch(() => {});
  }
  async #releaseFocus(entry) {
    if (!entry.attached) return;
    await this.#send(entry, 'Emulation.setFocusEmulationEnabled', { enabled:false }).catch(() => {});
  }
  async #applySettings(entry) {
    if (!entry.attached) return;
    const settings = entry.settings || {};
    if (settings.viewport) {
      await this.#send(entry, 'Emulation.setDeviceMetricsOverride', settings.viewport).catch(() => {});
    }
    if (settings.geolocation) {
      await this.#send(entry, 'Emulation.setGeolocationOverride', settings.geolocation).catch(() => {});
    }
    if (settings.media) {
      await this.#send(entry, 'Emulation.setEmulatedMedia', settings.media).catch(() => {});
    }
    if (settings.network) {
      await this.#send(entry, 'Network.emulateNetworkConditions', settings.network).catch(() => {});
    }
    if (settings.headers) {
      await this.#send(entry, 'Network.setExtraHTTPHeaders', { headers:settings.headers }).catch(() => {});
    }
    if (settings.userAgent) {
      await this.#send(entry, 'Network.setUserAgentOverride', { userAgent:settings.userAgent }).catch(() => {});
    }
    if (settings.touch !== undefined) {
      await this.#send(entry, 'Emulation.setTouchEmulationEnabled', { enabled:Boolean(settings.touch) }).catch(() => {});
    }
  }
  async #verify(entry, identity) {
    await this.#scope(entry);
    const current = await this.#message(entry, 'document');
    if (current.document !== identity.document) throw new TabError(codes.DOCUMENT_CHANGED, 'Document changed; take a fresh snapshot');
  }
  async #withoutControls(entry, identity, work) {
    const hidden = await this.#message(entry, 'capture-start');
    try {
      if (hidden.document !== identity.document) throw new TabError(codes.DOCUMENT_CHANGED, 'Document changed before observation');
      return await work();
    } finally {
      await this.#message(entry, 'capture-end', { capture: hidden.capture }).catch(() => {});
    }
  }
  async #setMode(entry, next) {
    if (next === 'agent') {
      await this.#scope(entry);
      if (!this.#connection.connected()) throw new Error('Daemon is offline');
    }
    const changed = entry.mode !== next;
    entry.mode = next;
    try {
      if (next === 'human') {
        await this.#releaseFocus(entry);
        await this.#detach(entry);
        try { await this.#message(entry, 'control', { mode: 'human', announce:changed }); } catch { await this.#install(entry, changed); }
      } else await this.#install(entry);
    } catch (error) {
      entry.mode = 'human';
      if (next === 'agent') { await this.#save(); this.#notify(entry); throw error; }
    }
    await this.#save();
    this.#notify(entry);
    return { mode: entry.mode };
  }
  async #open(id, args) {
    const chrome = this.#chrome, target = new URL(args.url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new TabError(codes.INVALID_REQUEST, 'HTTP(S) URL required');
    await this.#allowed(target.origin);
    if (this.#sessions.has(id)) throw new TabError(codes.CONFLICT, 'Duplicate session');
    const groupKey = typeof args.group === 'string' ? args.group : '';
    const named = typeof args.title === 'string' && args.title ? args.title : 'TabFerre 👉';
    const groupTitle = /^✨/.test(named) ? named : `✨️ ${named}`;
    const keepLive = Boolean(args.keepLive);
    let referrer = typeof args.referrer === 'string' && args.referrer ? args.referrer : '';
    if (referrer) {
      try { if (new URL(referrer).origin !== target.origin) referrer = ''; }
      catch { referrer = ''; }
    }
    let window;
    if (Number.isInteger(args.window) && args.window >= 0)
      window = await chrome.windows.get(args.window, { windowTypes: ['normal'] }).catch(() => null);
    if (!window) window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (window.incognito) throw new TabError(codes.INVALID_REQUEST, 'Use a regular Chrome window');
    const tab = await editTabs(() => chrome.tabs.create({ windowId: window.id, url: 'about:blank', active: false }));
    const entry = { id, tab: tab.id, origin: target.origin, mode: 'agent', groupKey, keepLive, dialog:null,
      console:[], errors:[], settings:{} };
    try {
      await this.#serial(`group:${window.id}`, async () => {
        const members = await Promise.all([...this.#sessions.values()].map(async item => {
          if ((item.groupKey || '') !== groupKey) return null;
          const member = await chrome.tabs.get(item.tab).catch(() => null);
          return member?.groupId === item.group ? member : null;
        }));
        const peer = members.find(member => member?.windowId === window.id && member.groupId >= 0);
        // Adding a tab can expand a collapsed group. Remember the user's state and restore it,
        // while leaving an intentionally expanded group expanded.
        const peerGroup = peer ? await chrome.tabGroups.get(peer.groupId).catch(() => null) : null;
        entry.group = await editTabs(() => chrome.tabs.group(peer ? { tabIds: [tab.id], groupId: peer.groupId } : { tabIds: [tab.id], createProperties: { windowId: window.id } }));
        // New rounds start collapsed: opening a tab must not push the user's tab strip open.
        // Expanding is reserved for a human takeover.
        if (!peer) await editTabs(() => chrome.tabGroups.update(entry.group, { title: groupTitle, color: 'green', collapsed: true }));
        else if (peerGroup?.collapsed) await editTabs(() => chrome.tabGroups.update(entry.group, { collapsed: true })).catch(() => {});
        this.#sessions.set(id, entry);
      });
      await this.#save();
      // A child opened from an existing page carries that page as its referrer and can inherit
      // keep-live. Both need the debugger before the first navigation, so navigate through CDP.
      let navigated = false;
      if (keepLive || referrer) {
        await this.#page(entry).catch(() => {});
        if (referrer) {
          try {
            await this.#send(entry, 'Page.navigate', { url: target.href, referrer });
            navigated = true;
          } catch {}
        }
      }
      if (!navigated) await editTabs(() => chrome.tabs.update(tab.id, { url: target.href, active: false }));
      return { mode: 'agent', windowId: window.id, groupId: entry.group,
        keepLive: Boolean(entry.keepLive && entry.attached) };
    } catch (error) {
      this.#forget(entry);
      await this.#save();
      await editTabs(() => chrome.tabs.remove(tab.id)).catch(() => {});
      throw error;
    }
  }
  async #identity(entry) {
    try { return await this.#message(entry, 'document'); }
    catch { return this.#install(entry); }
  }
  async #navigate(entry, action) {
    await this.#scope(entry);
    const page = await this.#page(entry);
    if (action === 'reload') {
      await this.#send(entry, 'Page.reload', { ignoreCache:false });
      return { ok:true, url:(await this.#chrome.tabs.get(entry.tab))?.url || null };
    }
    const history = await this.#send(entry, 'Page.getNavigationHistory');
    const entries = history?.entries || [], index = history?.currentIndex ?? entries.length - 1;
    const targetIndex = action === 'back' ? index - 1 : index + 1;
    const target = entries[targetIndex];
    if (!target) throw new Error(`No ${action} history entry`);
    if (new URL(target.url).origin !== entry.origin) throw new TabError(codes.ORIGIN_MISMATCH, `Navigation ${action} would leave the session origin`);
    await this.#send(entry, 'Page.navigateToHistoryEntry', { entryId:target.id });
    return { ok:true, url:target.url };
  }
  async #wait(entry, identity, args) {
    const condition = args.condition;
    const timeout = Math.max(100, Math.min(Number(args.timeout) || 8_000, 20_000));
    const deadline = Date.now() + timeout;
    const pattern = value => {
      if (typeof args.value !== 'string' || !args.value) return true;
      const escaped = args.value.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
      return new RegExp(`^${escaped}$`).test(String(value));
    };
    let lastError;
    while (Date.now() <= deadline) {
      try {
        const page = await this.#page(entry);
        if (condition === 'time') {
          const elapsed = Math.min(Number(args.value), timeout);
          await sleep(elapsed);
          return { ok:true, condition, elapsed };
        }
        if (condition === 'ref') {
          const state = args.state || 'visible';
          const result = await page.is(identity, { state, ref:args.value });
          if (result?.value === true) return { ok:true, condition, state, ref:args.value };
        } else if (condition === 'text') {
          const result = await page.read(identity);
          if (String(result?.text || '').includes(args.value)) return { ok:true, condition, value:args.value };
        } else if (condition === 'url') {
          const result = await page.status(identity);
          if (pattern(result?.url)) return { ok:true, condition, value:args.value, url:result.url };
        } else if (condition === 'load') {
          if (args.value === 'networkidle') {
            entry.inflight ||= new Map();
            const info = await page.status(identity);
            if (info.readyState === 'complete' && entry.inflight.size === 0 &&
                Date.now() - (entry.lastNetworkAt || 0) >= 500)
              return { ok:true, condition, state:'networkidle' };
          } else {
            const result = await page.status(identity);
            const ready = result?.readyState || 'complete';
            if (ready === 'complete' || (args.value === 'domcontentloaded' && ready === 'interactive'))
              return { ok:true, condition, state:ready };
          }
        } else throw new Error(`Unsupported wait condition: ${condition}`);
      } catch (error) { lastError = error; }
      await sleep(250);
    }
    throw new TabError(codes.WAIT_TIMEOUT, `Wait for ${condition} timed out${lastError ? `: ${lastError.message}` : ''}`);
  }
  async #find(entry, identity, args) {
    const page = await this.#page(entry);
    const locator = {
      ...(args.by === 'role' ? { role:args.value } : { [args.by]:args.value }),
      ...(args.name !== undefined ? { name:args.name } : {}),
      ...(args.exact ? { exact:true } : {})
    };
    const result = await page.find(identity, locator);
    if (result.count !== 1) throw new TabError(codes.LOCATOR_NOT_UNIQUE, `Expected one ${args.by} match; found ${result.count}`);
    const node = result.matches[0];
    const action = args.action || 'click';
    if (action === 'text') return page.get(identity, { kind:'text', ref:node.ref });
    if (['fill','type'].includes(action) && typeof args.text !== 'string') throw new Error('Locator action requires text');
    const actionArgs = { ref:node.ref, ...(typeof args.text === 'string' && { text:args.text }) };
    if (action === 'click') return this.#withoutControls(entry, identity, () => page.act(identity, action, actionArgs));
    return page.act(identity, action, actionArgs);
  }
  async #press(entry, args) {
    const data = keyData(args.key);
    const base = {
      key:data.key, code:data.code, windowsVirtualKeyCode:data.keyCode, nativeVirtualKeyCode:data.keyCode,
      modifiers:data.modifiers, ...(data.text && { text:data.text })
    };
    await this.#input(entry, 'Input.dispatchKeyEvent', { type:'keyDown', ...base });
    await this.#input(entry, 'Input.dispatchKeyEvent', { type:'keyUp', ...base, text:undefined });
    return { ok:true, key:args.key };
  }
  async #keyboard(entry, args) {
    const characters = [...args.text];
    const humanize = args.humanize !== false;
    const human = humanize && isHighRisk(entry.origin);
    if (args.mode === 'inserttext') {
      await this.#input(entry, 'Input.insertText', { text:args.text });
    } else {
      for (let index = 0; index < characters.length; index++) {
        const character = characters[index];
        if (character !== '\n' && /[^\x20-\x7e]/.test(character)) {
          // A committed IME character reaches the field as text, not as a virtual key code.
          await this.#input(entry, 'Input.insertText', { text:character });
        } else {
          const key = character === '\n' ? 'Enter' : character === ' ' ? 'Space' : character;
          let data;
          try { data = keyData(key); } catch { data = { key:character, code:'', keyCode:character.codePointAt(0), text:character }; }
          await this.#input(entry, 'Input.dispatchKeyEvent', {
            type:'keyDown', key:data.key, code:data.code, windowsVirtualKeyCode:data.keyCode,
            nativeVirtualKeyCode:data.keyCode, text:data.text ?? character
          });
          await this.#input(entry, 'Input.dispatchKeyEvent', {
            type:'keyUp', key:data.key, code:data.code, windowsVirtualKeyCode:data.keyCode, nativeVirtualKeyCode:data.keyCode
          });
        }
        if (humanize && index < characters.length - 1)
          await sleep(human
            ? (Math.random() < 0.07 ? 140 + Math.random() * 240 : 4 + Math.random() * 12)
            : 20 + Math.random() * 50);
      }
    }
    return { ok:true, mode:args.mode, length:characters.length, humanized:args.mode !== 'inserttext' && humanize };
  }
  async #wheel(entry, dx, dy) {
    const metrics = await this.#send(entry, 'Page.getLayoutMetrics');
    const viewport = metrics.cssLayoutViewport || metrics.cssVisualViewport || {};
    const x = Math.round((viewport.clientWidth || 800) / 2);
    const y = Math.round((viewport.clientHeight || 600) / 2);
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    // A wheel flick covers more ground per notch than the old micro-steps and
    // finishes in 100-300ms, inside the human band.
    const steps = Math.max(2, Math.min(5, Math.ceil(size / 300)));
    const budget = Date.now() + 4_000;
    for (let step = 0; step < steps; step++) {
      const remaining = budget - Date.now();
      if (remaining < 200) throw new Error('Wheel input stalled');
      await this.#input(entry, 'Input.dispatchMouseEvent', {
        type:'mouseWheel', x, y, deltaX:dx / steps, deltaY:dy / steps
      }, Math.min(this.#timeouts.input, remaining));
      if (step < steps - 1) await sleep(25 + Math.random() * 65);
    }
    return { ok:true, dx, dy, steps, humanized:true };
  }
  async #scroll(entry, args) {
    const dx = Number(args.dx) || 0, dy = Number(args.dy) || 0;
    if (!dx && !dy) return { ok:true, dx:0, dy:0, steps:0 };
    const human = args.humanize === true || (args.humanize !== false && isHighRisk(entry.origin));
    // Wheel dispatch waits for the renderer to acknowledge a frame. On a background tab that
    // acknowledgement can never arrive (infinite feeds make it worse), which used to wedge the
    // whole command. Human-like sites keep the paced wheel; everything else scrolls in the page.
    if (human) {
      const wheel = await Promise.race([
        this.#wheel(entry, dx, dy).catch(() => null),
        timeout(4_000, null)
      ]);
      if (wheel) return wheel;
    }
    return this.#message(entry, 'scroll', { dx, dy });
  }
  async #mouse(entry, args) {
    const pointer = entry.pointer || { x:0, y:0 };
    const x = finite(Number(args.x ?? pointer.x), 'x'), y = finite(Number(args.y ?? pointer.y), 'y');
    if (args.action === 'wheel') {
      const dx = Number(args.dx) || 0, dy = Number(args.dy) || 0;
      try {
        await this.#input(entry, 'Input.dispatchMouseEvent', {
          type:'mouseWheel', x, y, deltaX:dx, deltaY:dy
        }, 2_000);
      } catch {
        // The wheel never got acknowledged; scrolling in the page is the caller's intent.
        return { ...(await this.#message(entry, 'scroll', { dx, dy })), action:'wheel', x, y };
      }
    } else {
      const button = mouseButton(args.button);
      const type = { move:'mouseMoved', down:'mousePressed', up:'mouseReleased' }[args.action];
      if (!type) throw new Error('Invalid mouse action');
      const buttons = { left:1, right:2, middle:4, back:8, forward:16 }[button];
      await this.#input(entry, 'Input.dispatchMouseEvent', {
        type, x, y, button, buttons:type === 'mousePressed' ? buttons : 0, clickCount:type === 'mouseMoved' ? 0 : 1
      });
    }
    entry.pointer = { x, y };
    return { ok:true, action:args.action, x, y };
  }
  async #set(entry, args) {
    const page = await this.#page(entry);
    entry.settings ||= {};
    const setting = args.setting;
    if (setting === 'viewport') {
      const [width, height] = typeof args.value === 'string' ? args.value.split(/\s+/).map(Number) : [args.width, args.height];
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error('Invalid viewport');
      entry.settings.viewport = { width, height, deviceScaleFactor:Number(args.scale) || 1, mobile:false };
      await this.#send(entry, 'Emulation.setDeviceMetricsOverride', entry.settings.viewport);
    } else if (setting === 'device') {
      const preset = devices[args.value];
      if (!preset) throw new Error(`Unknown device: ${args.value}`);
      entry.settings.viewport = { width:preset.width, height:preset.height, deviceScaleFactor:preset.scale, mobile:preset.mobile };
      entry.settings.userAgent = preset.userAgent;
      entry.settings.touch = preset.mobile;
      await this.#applySettings(entry);
    } else if (setting === 'geo') {
      const [longitude, latitude] = typeof args.value === 'string'
        ? args.value.split(/\s+/).map(Number)
        : [args.x, args.y];
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error('Invalid geolocation');
      entry.settings.geolocation = { latitude, longitude };
      await this.#send(entry, 'Emulation.setGeolocationOverride', entry.settings.geolocation);
    } else if (setting === 'offline') {
      const offline = args.value === 'on';
      entry.settings.network = { offline, latency:0, downloadThroughput:-1, uploadThroughput:-1 };
      await this.#send(entry, 'Network.emulateNetworkConditions', entry.settings.network);
    } else if (setting === 'headers') {
      const raw = args.value ?? args.headers;
      const headers = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw new Error('Invalid headers');
      entry.settings.headers = { ...headers };
      await this.#send(entry, 'Network.setExtraHTTPHeaders', { headers:entry.settings.headers });
    } else if (setting === 'credentials') {
      const split = typeof args.value === 'string' ? args.value.indexOf(' ') : -1;
      if (typeof args.value === 'string' && split < 1) throw new Error('Invalid credentials');
      const [username, pass] = typeof args.value === 'string'
        ? [args.value.slice(0, split), args.value.slice(split + 1)] :
        [args.username, args.password];
      if (!username || pass === undefined) throw new Error('Invalid credentials');
      const token = btoa(`${username}:${pass}`);
      entry.settings.headers = { ...(entry.settings.headers || {}), Authorization:`Basic ${token}` };
      await this.#send(entry, 'Network.setExtraHTTPHeaders', { headers:entry.settings.headers });
    } else if (setting === 'media') {
      const values = typeof (args.value ?? args.media) === 'string'
        ? String(args.value ?? args.media).split(/\s+/) : [];
      const color = values.find(value => ['dark','light'].includes(value)) || 'no-preference';
      const motion = args.reduced_motion || values.includes('reduced-motion') ? 'reduce' : 'no-preference';
      entry.settings.media = { features:[
        { name:'prefers-color-scheme', value:color }, { name:'prefers-reduced-motion', value:motion }
      ] };
      await this.#send(entry, 'Emulation.setEmulatedMedia', entry.settings.media);
    } else throw new Error(`Unsupported setting: ${setting}`);
    await page.snapshot(await this.#identity(entry), false).catch(() => {});
    return { ok:true, setting, settings:publicSettings(entry.settings) };
  }
  async #annotate(entry, page, identity) {
    const { nodes } = await page.snapshot(identity, false, { interactive:true });
    const items = [];
    for (const node of nodes.filter(item => item.ref).slice(0, 100)) {
      const box = await page.get(identity, { kind:'box', ref:node.ref }).catch(() => null);
      const geometry = box?.value;
      if (geometry && Number.isFinite(geometry.x) && Number.isFinite(geometry.y))
        items.push({ n:items.length + 1, ref:node.ref, x:geometry.x, y:geometry.y, width:geometry.width, height:geometry.height });
    }
    return this.#message(entry, 'annotations-start', { items });
  }
  async #capture(entry, identity, args = {}) {
    const page = await this.#page(entry);
    let annotations;
    try {
      return await this.#withoutControls(entry, identity, async () => {
        if (args.annotated) annotations = await this.#annotate(entry, page, identity);
        const format = args.format || 'jpeg';
        const params = {
          format, fromSurface:true, captureBeyondViewport:Boolean(args.full),
          ...(format === 'jpeg' && { quality:Math.max(1, Math.min(Number(args.quality) || 55, 100)) })
        };
        if (args.full) {
          const metrics = await this.#send(entry, 'Page.getLayoutMetrics');
          const size = metrics.cssContentSize || metrics.contentSize;
          if (size?.width && size?.height) params.clip = { x:0, y:0, width:size.width, height:size.height, scale:1 };
        }
        const { data } = await this.#send(entry, 'Page.captureScreenshot', params);
        return { data, format, full:Boolean(args.full), annotated:Boolean(args.annotated) };
      });
    } finally {
      if (annotations?.annotation)
        await this.#message(entry, 'annotations-end', { annotation:annotations.annotation }).catch(() => {});
    }
  }
  async #pdf(entry, identity) {
    return this.#withoutControls(entry, identity, async () => {
      const result = await this.#send(entry, 'Page.printToPDF', { printBackground:true, preferCSSPageSize:true });
      return { data:result.data, format:'pdf' };
    });
  }
  async #dialog(entry, args) {
    if (args.action === 'status') return { dialog:entry.dialog || null };
    if (!entry.dialog) throw new Error('No JavaScript dialog is open');
    if (!['accept','dismiss'].includes(args.action)) throw new Error('Invalid dialog action');
    await this.#send(entry, 'Page.handleJavaScriptDialog', {
      accept:args.action === 'accept', ...(args.text && { promptText:args.text })
    });
    const dialog = entry.dialog;
    entry.dialog = null;
    return { dialog, accepted:args.action === 'accept' };
  }
  #events(entry, kind, clear) {
    const value = [...(entry[kind] || [])];
    if (clear) entry[kind] = [];
    return { [kind]:value };
  }
  async #run(id, action, args) {
    if (action === 'open') return this.#open(id, args);
    const entry = this.#sessions.get(id);
    if (!entry) throw new TabError(codes.NO_SUCH_TAB, 'No such managed tab');
    if (action === 'handoff') return this.#setMode(entry, 'human');
    if (action === 'ungroup') {
      // Ending a round removes its Chrome group without closing pages the human has taken over.
      const tab = await this.#chrome.tabs.get(entry.tab).catch(() => null);
      if (tab && tab.groupId >= 0) await editTabs(() => this.#chrome.tabs.ungroup([entry.tab]));
      entry.group = -1;
      entry.groupKey = '';
      await this.#save();
      return { mode: entry.mode, ungrouped: true };
    }
    if (entry.mode !== 'agent') throw new TabError(codes.HUMAN_CONTROL, 'Human has control');
    if (action === 'close') {
      await editTabs(() => this.#chrome.tabs.remove(entry.tab));
      this.#forget(entry);
      await this.#save();
      return { mode: 'closed' };
    }
    await this.#scope(entry);
    if (['back','forward','reload'].includes(action)) return this.#navigate(entry, action);
    if (action === 'keep_live') {
      entry.keepLive = Boolean(args.enabled);
      await this.#page(entry);
      await this.#applyKeepLive(entry);
      await this.#save();
      return { keepLive:entry.keepLive };
    }
    if (action === 'dialog') {
      if (args.action !== 'status') await this.#page(entry);
      return this.#dialog(entry, args);
    }
    if (action === 'console') { await this.#diagnostics(entry); return this.#events(entry, 'console', Boolean(args.clear)); }
    if (action === 'errors') { await this.#diagnostics(entry); return this.#events(entry, 'errors', Boolean(args.clear)); }
    if (action === 'navigate') {
      const url = new URL(args.url);
      if (url.origin !== entry.origin || url.username || url.password) throw new TabError(codes.ORIGIN_MISMATCH, 'Origin mismatch');
      await editTabs(() => this.#chrome.tabs.update(entry.tab, { url: url.href }));
      return { ok: true };
    }
    const identity = await this.#identity(entry);
    if (action === 'wait') return this.#wait(entry, identity, args);
    if (action === 'read') return (await this.#page(entry)).read(identity);
    if (action === 'get') return (await this.#page(entry)).get(identity, args);
    if (action === 'is') return (await this.#page(entry)).is(identity, args);
    if (action === 'find') return this.#withInput(entry, () => this.#find(entry, identity, args));
    if (action === 'press') { await this.#page(entry); return this.#withInput(entry, () => this.#press(entry, args)); }
    if (action === 'keyboard') { await this.#page(entry); return this.#withInput(entry, () => this.#keyboard(entry, args)); }
    if (action === 'mouse') { await this.#page(entry); return this.#withInput(entry, () => this.#mouse(entry, args)); }
    if (action === 'set') return this.#set(entry, args);
    if (action === 'pdf') return this.#pdf(entry, identity);
    if (action === 'screenshot') return this.#capture(entry, identity, args);
    if (action === 'scroll') return this.#withInput(entry, () => this.#scroll(entry, args));
    const page = await this.#page(entry);
    if (action === 'snapshot') return this.#withoutControls(entry, identity, () => page.snapshot(identity, true, args));
    if (action === 'frame_main' && typeof page.frame === 'function') return page.frame(identity, { main:true });
    if (action === 'frame' && typeof page.frame === 'function') return page.frame(identity, args);
    if (action === 'click' && args.new_tab) {
      const href = await page.get(identity, { kind:'attr', ref:args.ref, attribute:'href' });
      if (!href?.value) throw new TabError(codes.INVALID_REQUEST, 'New-tab click requires a link with an href');
      const target = new URL(href.value);
      if (target.origin !== entry.origin) throw new TabError(codes.ORIGIN_MISMATCH, 'New-tab link leaves the session origin');
      const download = await page.get(identity, { kind:'attr', ref:args.ref, attribute:'download' }).catch(() => null);
      if (download?.value !== null) throw new TabError(codes.HUMAN_CONTROL, 'Downloads require human control');
      const current = await page.get(identity, { kind:'url' }).catch(() => null);
      let referrer = current?.value;
      try { if (new URL(referrer).origin !== entry.origin) referrer = `${entry.origin}/`; }
      catch { referrer = `${entry.origin}/`; }
      return { newTabUrl:target.href, referrer };
    }
    if (!elementActions.has(action)) throw new TabError(codes.UNKNOWN_ACTION, 'Unknown tab action');
    if (action === 'click')
      return this.#withInput(entry, () => this.#withoutControls(entry, identity, () => page.act(identity, action, args)));
    return this.#withInput(entry, () => page.act(identity, action, args));
  }
}
