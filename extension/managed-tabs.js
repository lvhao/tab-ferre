import { NativePage } from './native-page.js';
import { codes, TabError, codeFor } from './errors.js';
import { isHighRisk } from './policy.js';
import { Command } from './command.js';
import { NativeInput } from './input.js';
import { createRhythm, randomSeed, estimateInputBudget } from './humanize.js';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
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
// Keep in sync with title.js: the marker is a fixed literal so strip() stays stable across locales.
const titleSanitize = (raw, max = 2_000) =>
  String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, max);
const titleMark = original => original ? `⏸ 需人工 · ${original}` : '⏸ 需人工';
const titleStrip = value => {
  if (!value.startsWith('⏸ 需人工')) return value;
  const rest = value.slice('⏸ 需人工'.length);
  return rest.startsWith(' · ') ? rest.slice(3) : rest;
};
// `*` is a wildcard, but building `.*` per star let a value full of stars backtrack
// exponentially and wedge the extension. Walking the star-free chunks from both ends never
// backtracks and keeps the anchoring the pattern had; folding is left to the caller, as before.
const matchesPattern = (value, pattern) => {
  const chunks = pattern.split('*');
  if (chunks.length === 1) return value === chunks[0];
  const head = chunks[0], tail = chunks[chunks.length - 1];
  if (!value.startsWith(head) || !value.endsWith(tail)) return false;
  const end = value.length - tail.length;
  let at = head.length;
  for (let index = 1; index < chunks.length - 1; index++) {
    if (!chunks[index]) continue;
    const found = value.indexOf(chunks[index], at);
    if (found < 0) return false;
    at = found + chunks[index].length;
  }
  return at <= end;
};
const localized = (chrome, key, fallback, substitutions = []) => {
  try { return chrome.i18n?.getMessage(key, substitutions) || fallback; } catch { return fallback; }
};
const groupName = title => String(title || '')
  .replace(/^✋\s*(?:需要人工|Needs you)\s*·\s*/, '')
  .replace(/^✨️?\s*/, '')
  .trim();
const groupWarning = (chrome, name) => localized(chrome, 'groupNeedsHuman', `✋ Needs you · ${name}`, [name]);
const groupWarned = title => /^✋\s*(?:需要人工|Needs you)\s*·/.test(String(title || ''));
// Chrome's DownloadItem has no tab id, so a page-started download is attributed causally: it
// belongs to an agent tab only when that tab ran a click-like action within the last moments and
// the request still names the page or link that action targeted. A static set of links is not
// enough, because a person's page can embed an iframe from the agent's origin and click a link
// there — it shares every URL while nobody in the agent tab acted.
//
// Origin plus path is narrow enough to avoid matching a different page on the same site, and
// leaves query strings (which can carry tokens) out of the comparison.
function downloadKey(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}${url.pathname}`;
  } catch { return null; }
}
function downloadOrigin(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch { return null; }
}
// A file the page builds in memory reaches the download as blob: (or data:); that form carries
// no comparable path, so the recent action is the only evidence of which tab made it.
function opaqueDownload(value) {
  try {
    const protocol = new URL(String(value || '')).protocol;
    return protocol === 'blob:' || protocol === 'data:';
  } catch { return false; }
}
const downloadCauseDefault = 2_000;
// The window is short by design; the cap keeps one runaway click loop from retaining causes.
const downloadCauseLimit = 16;
function downloadCauseWindow(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 0 ? Math.min(Math.round(ms), 60_000) : downloadCauseDefault;
}
export const elementActions = new Set(['click','tap','dblclick','type','hover','focus','check','uncheck','drag','scrollintoview','fill','select']);
export const keepLiveModes = new Set(['live','throttled','frozen']);
export const WAKE_ACTIONS = new Set([
  'snapshot','read','extract','get','is','find','wait','click','tap','dblclick','fill','type',
  'secret_fill','text','press','keyboard','hover','focus','check','uncheck','select','drag',
  'scrollintoview','scroll','login','login_state','login_result','download','pdf','screenshot',
  'set','mouse','frame','frame_main','navigate','back','forward','reload','dialog','console','errors',
  ...elementActions
]);
const normalizeKeepLiveMode = (value, legacy) =>
  keepLiveModes.has(value) ? value : (legacy ? 'live' : 'throttled');
// Actions whose click can start a download; Enter does too when it submits a form or follows a link.
const downloadsCausedBy = new Set(['click','tap','dblclick']);
const pressesEnter = key => String(key || '').split('+').at(-1) === 'Enter';
// Actions that can start a navigation or a background round trip. Hover/focus/scroll change
// nothing the next snapshot reads, so settling after them only adds latency.
const settleActions = new Set(['click','tap','dblclick','type','fill','check','uncheck','select','drag','press','keyboard','navigate','back','forward','reload']);
const settleDefaults = { quiet:500, timeout:8_000, grace:250 };
// CDP events that can change what settle is waiting for. Console and diagnostic events are
// deliberately absent: logging does not make a page unstable. Network starts only move the
// quiet deadline (the settle timer is recomputed), terminal network events wake the loop.
const settleWakeEvents = new Set([
  'Page.frameAttached', 'Page.frameDetached', 'Page.frameNavigated',
  'Page.frameStartedLoading', 'Page.frameStoppedLoading', 'Page.navigatedWithinDocument',
  'Page.domContentEventFired', 'Page.loadEventFired',
  'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed',
  'Network.loadingFinished', 'Network.loadingFailed'
]);
// Sentinel rejection used to cut a hung page-state poll short when a JavaScript dialog opens.
const dialogOpened = Object.freeze({ dialog:true });
// A navigation that commits and then stops without Page.frameStoppedLoading (cancelled, crashed
// renderer) must not disable settling for the rest of the session; past this age it stops counting.
const navigationPendingLimit = 60_000;
const commandTimeouts = { normal:10_000, heavy:18_000, wait:14_000, input:2_500, handoff:2_000 };
const heavyCommands = new Set(['open','snapshot','screenshot','pdf','extract']);
const textCommands = new Set(['type','fill','keyboard']);
const limitFor = (action, timeouts, args, highRisk = false) => {
  // Per-key typing spends real time between characters; size the deadline to the text so
  // long inputs do not look like a wedged tab. Human-like typing is slower by design, so
  // its deadline uses the rhythm kernel's own budget estimate.
  if (textCommands.has(action) && typeof args?.text === 'string') {
    const characters = [...args.text].length;
    const flat = timeouts.normal + Math.min(20_000, characters * 40);
    return highRisk ? Math.max(flat, estimateInputBudget(characters)) : flat;
  }
  return action === 'wait' ? timeouts.wait
    : heavyCommands.has(action) ? timeouts.heavy : timeouts.normal;
};
const devices = {
  'iPhone 14': { width:390, height:844, scale:3, mobile:true,
    userAgent:`${'Mozilla'}/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1` },
  'iPhone 15 Pro': { width:393, height:852, scale:3, mobile:true,
    userAgent:`${'Mozilla'}/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1` },
  'Pixel 7': { width:412, height:915, scale:2.625, mobile:true,
    userAgent:`${'Mozilla'}/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36` }
};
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
  #groupState = new Map();
  #queues = new Map();
  #commands = new Map();
  #ownedDownloads = new Map();
  // One-time fill tokens are consumed here, before any page work, so a replayed command can
  // never reach the input even if the host retries the same message.
  #fillTokens = new Map();
  // Title work has its own per-session queue: it never blocks commands or #ready, and the
  // worker id plus per-entry seq let the page discard messages from a superseded SW or task.
  #titleWorker = crypto.randomUUID();
  #titleQueues = new Map();
  #saving = Promise.resolve();
  #ready;
  #downloadCauseMs;

  constructor(chrome, connection, { timeouts, downloadCauseMs } = {}) {
    this.#chrome = chrome;
    this.#connection = connection;
    this.#timeouts = { ...commandTimeouts, ...timeouts };
    this.#downloadCauseMs = downloadCauseWindow(
      downloadCauseMs ?? globalThis.process?.env?.TAB_FERRE_DOWNLOAD_CAUSE_MS);
    this.#ready = this.#restore();
    this.#guardDownloads();
    chrome.tabs.onUpdated.addListener((tab, change) => {
      if (change.status === 'complete' || (change.url && change.url !== 'about:blank')) this.#owned(tab, async entry => {
        const current = await this.#browser(entry).tabs.get(tab);
        if (current.url === 'about:blank' && current.pendingUrl) return;
        if (new URL(current.url).origin !== entry.origin && current.url !== 'about:blank') {
          // A redirect changes the document's scope, not who owns the tab. Drop the
          // debugger and old refs while away; #scope rejects commands until the page
          // returns. Only an actual takeover should require the user to return control.
          await this.#releaseFocus(entry);
          await this.#detach(entry);
        } else if (current.status === 'complete') {
          // A frozen renderer cannot answer executeScript/sendMessage. Its page is installed
          // after the next command wakes it, so the load event leaves it alone. A frozen
          // session whose page was never frozen (open pre-attach, or a skipped active-tab
          // freeze) still installs and applies normally.
          const frozen = entry.keepLiveMode === 'frozen' && entry.attached &&
            entry.appliedMode !== undefined;
          if (!frozen) {
            await this.#install(entry);
            if (entry.mode === 'agent')
              await this.#applyMode(entry, entry.keepLiveMode, { strict:false });
          }
        }
        if (current.status === 'complete' && entry.mode === 'human') this.#scheduleTitle(entry);
      });
    });
    chrome.tabs.onRemoved.addListener(tab => this.#owned(tab, async entry => {
      this.#forget(entry);
      entry.mode = 'closed';
      this.#notify(entry);
      await this.#save(entry);
      await this.#syncGroup(entry).catch(() => {});
    }));
    chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
      const entry = [...this.#sessions.values()].find(item => item.tab === tabId);
      if (!entry?.attached) return;
      // Chrome can drop the debugger on its own: a renderer crash, another client attaching,
      // a target that went away. That is not the person taking the tab, so the session stays
      // with the agent: the next action re-attaches, and an action caught mid-detach fails
      // with the reason instead of silently handing the tab over.
      entry.attached = false;
      entry.page = undefined;
      entry.appliedMode = undefined;
      entry.woken = false;
      entry.detached = { reason: text(reason) || 'unknown', at: Date.now() };
      this.#owned(tabId, item => this.#notify(item, { debugger: { detached: item.detached.reason } }));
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
      } else if (method === 'Page.frameAttached') {
        // Frame trees live in NativePage; only the tab that owns the frame may invalidate them.
        entry.page?.invalidateFrames();
      } else if (method === 'Page.frameDetached') {
        // A detached frame can never deliver the terminal network events its requests still owe
        // this session, so they must not keep blocking settle or networkidle.
        this.#dropInflight(entry, info => info.frameId === params.frameId);
        entry.page?.invalidateFrames();
      } else if (method === 'Page.frameNavigated') {
        // The first top-level commit identifies the main frame; later commits and in-page
        // history changes mark navigation activity for the settle window.
        if (!params.frame?.parentId) {
          entry.topFrame ||= params.frame?.id;
          entry.navigationAt = Date.now();
          entry.navigationPendingAt = 0;
          const loaderId = text(params.frame?.loaderId);
          entry.loaderId = loaderId || null;
          // A top-level commit replaces the document and every child frame below it. Requests
          // that belonged to the previous loader can never report a terminal event on this
          // session (the common case is a cross-site iframe whose Document finishes on its own
          // target), so drop them instead of letting one page poison every later settle.
          this.#dropInflight(entry, info => !loaderId || info.loaderId !== loaderId);
        }
        entry.page?.invalidateFrames();
      } else if (method === 'Page.frameStartedLoading') {
        if (!entry.topFrame || params.frameId === entry.topFrame) {
          entry.navigationAt = Date.now();
          entry.navigationPendingAt = Date.now();
        }
      } else if (method === 'Page.frameStoppedLoading') {
        if (!entry.topFrame || params.frameId === entry.topFrame) entry.navigationPendingAt = 0;
      } else if (method === 'Page.navigatedWithinDocument') {
        if (!entry.topFrame || params.frameId === entry.topFrame) {
          entry.navigationAt = Date.now();
        }
        // pushState/replaceState do not reload the document, so the cached top URL would stay
        // stale until the next navigation without this event.
        entry.page?.syncDocumentUrl(params.frameId, text(params.url));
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
        // The loader/frame tags are what lets a top-level commit tell the new document's
        // requests from ones the previous document left behind. Keep no URLs: request URLs can
        // carry tokens, and nothing here needs them.
        entry.inflight.set(params.requestId, {
          at:Date.now(),
          frameId:text(params.frameId) || null,
          loaderId:text(params.loaderId) || null,
          type:text(params.type) || null
        });
        entry.lastNetworkAt = Date.now();
      } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        entry.inflight ||= new Map();
        entry.inflight.delete(params.requestId);
        entry.lastNetworkAt = Date.now();
      }
      if (method === 'Page.javascriptDialogOpening') {
        for (const reject of [...(entry.dialogWaiters || [])]) reject(dialogOpened);
        entry.dialogWaiters?.clear();
      }
      if (settleWakeEvents.has(method)) this.#wakeSettle(entry);
      if (method === 'Page.javascriptDialogOpening' &&
          ['alert', 'beforeunload'].includes(params.type)) {
        this.#chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept:true }).catch(() => {});
      }
    });
    chrome.permissions.onRemoved.addListener(() => {
      for (const entry of this.#sessions.values()) this.#owned(entry.tab, async item => {
        try { await this.#allowed(item.origin, this.#browser(item)); } catch { await this.#setMode(item, 'human'); }
      });
    });
  }
  async inventory() {
    await this.#ready;
    return [...this.#sessions.values()].map(({ id, mode }) => ({ id, mode }));
  }
  async execute(id, action, args = {}) {
    await this.#ready;
    // Interrupt must not queue behind the command it is meant to stop: it aborts the in-flight
    // command and takes the tab to human control in the same call.
    if (action === 'interrupt') return this.#interrupt(id);
    return this.#execute(id, action, args, async () => {
      if (!this.#connection.connected()) throw new TabError(codes.DAEMON_OFFLINE, 'Host is offline');
      try { return await this.#run(id, action, args); }
      catch (error) {
        const failure = typeof error?.code === 'string' && error.code
          ? error : new TabError(codeFor(error), error?.message ?? String(error), error);
        // The dispatch fact is set by the command that owned the work; wrapping must not lose
        // it, or the host cannot tell a safe retry from a possible double action.
        if (typeof error?.dispatched === 'boolean') failure.dispatched = error.dispatched;
        if (error?.details && !failure.details) failure.details = error.details;
        // A challenge page is a risk-control stop: yield the tab before returning, so the
        // person can act even if the agent never calls handoff. A rate limit (tier 1) is not
        // a takeover: it stays with the agent under the host's retry cooldown.
        if (failure.code === codes.CHALLENGE && failure.details?.tier !== 1)
          await this.#handoffChallenge(id, failure);
        throw failure;
      }
    });
  }
  async #interrupt(id) {
    const entry = this.#sessions.get(id);
    if (!entry) throw new TabError(codes.NO_SUCH_TAB, 'No such managed tab');
    const command = this.#commands.get(id);
    let interrupted = false;
    if (command) {
      command.interrupt();
      interrupted = true;
    }
    // The in-flight command unwinds at once and its queue slot frees; the handoff then runs
    // behind it so no command can start between the abort and the mode change.
    return this.#serial(id, async () => {
      const current = this.#sessions.get(id);
      if (!current) throw new TabError(codes.NO_SUCH_TAB, 'No such managed tab');
      if (current.mode === 'human') return { mode:'human', interrupted, tabId: current.tab };
      const handoff = new Command(this.#chrome, this.#timeouts.handoff, 'interrupt');
      this.#commands.set(id, handoff);
      try {
        const result = await handoff.run(() => this.#setMode(current, 'human'));
        return { ...result, interrupted, tabId: current.tab };
      } finally { this.#commands.delete(id); }
    });
  }
  async #handoffChallenge(id, error) {
    const entry = this.#sessions.get(id);
    if (!entry || entry.mode !== 'agent') return;
    // #run has unwound, including input/capture cleanup. Keep its queue slot, but give
    // safety work a fresh budget rather than reusing a possibly aborted command.
    const handoff = new Command(this.#chrome, this.#timeouts.handoff, 'handoff');
    this.#commands.set(id, handoff);
    try {
      const handed = await handoff.run(() => this.#setMode(entry, 'human', { strict:true }));
      // The host mints the restore token against this tab id, so report it with the failure.
      error.details = { ...(error.details || {}), tabId: entry.tab, mode: handed?.mode || 'human' };
      error.message = `${error.message}; the tab has been handed off to the human`;
    } catch {
      error.message = `${error.message}; automatic handoff could not be confirmed; stop and request human takeover`;
    }
  }
  #execute(id, action, args, work) {
    return this.#serial(id, async () => {
      const entry = this.#sessions.get(id);
      const command = new Command(this.#chrome,
        limitFor(action, this.#timeouts, args, entry ? isHighRisk(entry.origin) : false), action);
      this.#commands.set(id, command);
      try {
        return await command.run(async () => {
          if (entry && this.#sessions.get(id) === entry)
            await this.#enterWake(entry, action, args);
          return work();
        });
      }
      catch (error) {
        if (error && typeof error === 'object' && typeof error.dispatched !== 'boolean')
          error.dispatched = command.dispatched;
        // Say why the debugger went away: an action that lost it mid-flight must not look
        // like the person taking the tab. The host reads details.reason to explain the stop.
        if (entry?.detached && (error?.code ?? codeFor(error)) === codes.DEBUGGER_DETACHED) {
          const detached = new TabError(codes.DEBUGGER_DETACHED, String(error?.message ?? error),
            error instanceof Error ? error : undefined);
          detached.details = { reason: entry.detached.reason };
          detached.dispatched = typeof error?.dispatched === 'boolean' ? error.dispatched : command.dispatched;
          throw detached;
        }
        throw error;
      }
      finally {
        if (entry && entry.woken === true && this.#sessions.get(id) === entry &&
            entry.mode === 'agent' && entry.attached) {
          entry.woken = false;
          await this.#applyMode(entry, entry.keepLiveMode, { strict:false, raw:true });
        }
        this.#commands.delete(id);
      }
    });
  }
  // A frozen renderer cannot answer renderer-side CDP or page messages until the page is
  // active again. Every page-touching command wakes the tab at the command entry, inside the
  // command's own deadline, and the finally block restores the idle mode afterwards.
  async #enterWake(entry, action, args) {
    if (!WAKE_ACTIONS.has(action)) return;
    // A renderer blocked on a dialog cannot answer wake CDP; the dialog must be handled
    // first, and status is a pure read of the dialog state.
    if (action === 'dialog' && (args?.action === 'status' || entry.dialog)) return;
    if (entry.mode !== 'agent') return;
    // Validate the tab and origin before attaching so a command against a moved/deleted tab
    // never touches the wrong document with wake CDP.
    await this.#scope(entry);
    await this.#page(entry);
    await this.#wake(entry);
  }
  async #wake(entry) {
    if (entry.woken) return;
    entry.appliedMode = null;
    if (!entry.attached) return;
    try {
      await this.#send(entry, 'Page.setWebLifecycleState', { state:'active' }).catch(() => {});
      await this.#send(entry, 'Emulation.setFocusEmulationEnabled', { enabled:true }).catch(() => {});
    } finally {
      entry.woken = true;
    }
  }
  // Record that this action has reached the browser. Placed at the last point before the
  // page can act, not at the first browser read: a missing tab or a failed debugger attach
  // still proves nothing has happened and stays retryable.
  #dispatch(id) { this.#commands.get(id)?.dispatch(); }
  #browser(entry) { return this.#commands.get(entry.id)?.chrome || this.#chrome; }
  #pause(entry, milliseconds) {
    return this.#commands.get(entry.id)?.pause(milliseconds) || sleep(milliseconds);
  }
  // Settle waits on the tab's own events instead of polling on a fixed cadence: any CDP event
  // that can change readiness, navigation or network state wakes the loop at once. A bounded
  // timer still wakes it when nothing is evented (a page whose document changes without CDP
  // events, or a lost event), so missing events only cost latency, never correctness.
  #wakeSettle(entry) {
    if (!entry.settleWaiters?.size) return;
    for (const resolve of [...entry.settleWaiters]) resolve();
  }
  #settleWait(entry, command, milliseconds) {
    return new Promise(resolve => {
      const waiters = entry.settleWaiters ||= new Set();
      let done = false;
      const signal = command?.signal;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, milliseconds));
      timer?.unref?.();
      waiters.add(finish);
      if (signal) {
        if (signal.aborted) finish();
        else signal.addEventListener('abort', finish, { once:true });
      }
    });
  }
  async switchControl(message, sender) {
    await this.#ready;
    const entry = this.#sessions.get(message.session);
    if (sender.id !== this.#chrome.runtime.id || message.type !== 'switch' || !entry ||
        entry.tab !== sender.tab?.id || sender.frameId !== 0 || new URL(sender.url).origin !== entry.origin)
      throw new Error('Not a managed tab');
    return this.#execute(entry.id, 'switch', {}, () => {
      if (this.#sessions.get(entry.id) !== entry) throw new Error('Not a managed tab');
      if (entry.mode !== message.expected) throw new Error('Control changed; try again');
      return this.#setMode(entry, entry.mode === 'agent' ? 'human' : 'agent');
    });
  }
  // Title work is best-effort: handoff/resume/#ready never wait for it, failures are swallowed,
  // and each task is bounded by a 2000ms budget. A newer schedule bumps titleSeq so a late task
  // skips every side effect and the page drops stale seqs.
  #scheduleTitle(entry) {
    if (!entry) return undefined;
    entry.titleSeq = (Number.isFinite(entry.titleSeq) ? entry.titleSeq : 0) + 1;
    const target = entry.mode, seq = entry.titleSeq, id = entry.id;
    const previous = this.#titleQueues.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.#runTitle(entry, target, seq)).catch(() => {});
    this.#titleQueues.set(id, task);
    const cleanup = () => { if (this.#titleQueues.get(id) === task) this.#titleQueues.delete(id); };
    task.then(cleanup, cleanup);
    return undefined;
  }
  #runTitle(entry, target, seq) {
    const valid = () => Number.isFinite(seq) && entry.titleSeq === seq &&
      this.#sessions.get(entry.id) === entry && entry.mode === target;
    let timer;
    const work = (async () => {
      if (!valid()) return;
      const tab = await this.#chrome.tabs.get(entry.tab).catch(() => null);
      if (!tab || !/^https?:/i.test(String(tab.url || '')) || !valid()) return;
      await this.#chrome.scripting.executeScript({ target: { tabId: entry.tab }, files: ['title.js'] });
      if (!valid()) return;
      await this.#chrome.tabs.sendMessage(entry.tab, {
        type: 'title', worker: this.#titleWorker, seq,
        action: target === 'human' ? 'apply' : 'restore',
        session: entry.id, original: entry.titleOriginal
      }, { frameId: 0 });
    })().catch(() => {});
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 2_000); });
    return Promise.race([work, timeout]).catch(() => {}).finally(() => clearTimeout(timer));
  }
  // Test hook: wait for every queued title task and the storage writes it triggered.
  async titlesSettled(id) {
    await this.#ready.catch(() => {});
    const ids = id === undefined ? [...this.#titleQueues.keys()] : [id];
    for (const key of ids) {
      while (this.#titleQueues.has(key)) {
        const task = this.#titleQueues.get(key);
        await task.catch(() => {});
        if (this.#titleQueues.get(key) === task) break;
      }
    }
    await this.#saving.catch(() => {});
  }
  async updateTitle(message, sender) {
    await this.#ready;
    if (sender?.id !== this.#chrome.runtime.id || message?.type !== 'title-changed' ||
        typeof message.session !== 'string' || !sender?.tab || sender.frameId !== 0 ||
        typeof message.title !== 'string') return false;
    const entry = this.#sessions.get(message.session);
    if (!entry || entry.tab !== sender.tab.id || entry.mode !== 'human') return false;
    const title = titleSanitize(message.title);
    if (title === entry.titleOriginal) return false;
    entry.titleOriginal = title;
    try { this.#save(entry).catch(() => {}); } catch {}
    return true;
  }
  async handoffAll() {
    await this.#ready;
    await Promise.allSettled([...this.#queues.values()]);
    await Promise.allSettled([...this.#sessions.values()].map(entry =>
      this.#execute(entry.id, 'handoff', {}, () => this.#sessions.has(entry.id) &&
        this.#setMode(entry, 'human'))));
  }
  async #restore() {
    const chrome = this.#chrome;
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    const { bindings = [] } = await chrome.storage.session.get('bindings');
    for (const entry of bindings) {
      try {
        await chrome.tabs.get(entry.tab);
        entry.mode = 'human';
        entry.keepLiveMode = normalizeKeepLiveMode(entry.keepLiveMode, Boolean(entry.keepLive));
        entry.keepLive = entry.keepLiveMode === 'live';
        entry.appliedMode = undefined;
        entry.woken = false;
        entry.titleOriginal = typeof entry.titleOriginal === 'string' ? titleSanitize(entry.titleOriginal) : '';
        entry.titleSeq = 0;
        entry.dialog = null;
        entry.console = [];
        entry.errors = [];
        entry.settings = {};
        this.#sessions.set(entry.id, entry);
        await this.#message(entry, 'control', { mode: 'human', announce:false }).catch(() => {});
        await this.#syncGroup(entry).catch(() => {});
        this.#scheduleTitle(entry);
      } catch {}
    }
    await this.#updateBadge().catch(() => {});
  }
  #save(entry, cleanup = false) {
    const bindings = [...this.#sessions.values()].map(({ id, tab, origin, mode, group, groupKey, keepLiveMode, titleOriginal }) => {
      const normalized = normalizeKeepLiveMode(keepLiveMode);
      return { id, tab, origin, mode, group, groupKey,
        keepLiveMode:normalized, keepLive:normalized === 'live',
        titleOriginal: typeof titleOriginal === 'string' ? titleOriginal : '' };
    });
    const command = this.#commands.get(entry.id), chrome = this.#browser(entry);
    this.#saving = this.#saving.catch(() => {}).then(() => cleanup && command
      ? command.cleanup(() => this.#chrome.storage.session.set({ bindings }))
      : chrome.storage.session.set({ bindings }));
    const saving = this.#saving;
    return command && !cleanup ? command.call(() => saving) : saving;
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
      if (entry) return this.#execute(entry.id, 'event', {}, () =>
        this.#sessions.has(entry.id) && work(entry));
    }).catch(() => {});
  }
  #notify(entry, extra) {
    this.#connection.notify({ type: 'event', session: entry.id, mode: entry.mode, ...extra });
  }
  #forget(entry) {
    entry.page = undefined;
    entry.attached = false;
    entry.appliedMode = undefined;
    entry.woken = false;
    entry.dialog = null;
    entry.console = [];
    entry.errors = [];
    entry.settings = {};
    this.#sessions.delete(entry.id);
    for (const [id, owned] of this.#ownedDownloads) {
      if (owned.session !== entry.id) continue;
      this.#ownedDownloads.delete(id);
      // A session that goes away must not leave its download record or partial file behind.
      void this.#discardDownload(this.#chrome.downloads, id);
    }
  }
  // Page-initiated downloads never belong to the agent: a Content-Disposition response must not
  // drop an unmanaged file on disk. Explicit download ids are registered as owned and exempt.
  #guardDownloads() {
    const downloads = this.#chrome.downloads;
    if (typeof downloads?.onCreated?.addListener !== 'function') return;
    downloads.onCreated.addListener(item => { void this.#guardedDownload(item); });
  }
  async #guardedDownload(item) {
    try {
      const id = item?.id;
      if (!Number.isInteger(id) || id <= 0) return;
      // Incognito downloads belong to a person's private window, never to a managed tab: #open
      // refuses incognito windows, and matching a private tab by URL would be a false kill.
      if (item.incognito === true) return;
      if (item.byExtensionId !== undefined && item.byExtensionId === this.#chrome.runtime?.id) return;
      if (this.#ownedDownloads.has(id)) return;
      // Chrome does not set tabId on a real click; keep it as a fast path in case a future
      // revision adds it, but never require it.
      if (Number.isInteger(item.tabId) && item.tabId >= 0) {
        const entry = [...this.#sessions.values()].find(candidate => candidate.tab === item.tabId);
        if (!entry || entry.mode !== 'agent') return;
        await this.#blockDownload(entry, item, 'tab');
        return;
      }
      await this.#attributeDownload(item);
    } catch {}
  }
  async #attributeDownload(item) {
    // Without the tab list no ownership can be proved; letting the person keep the file is
    // narrower than blocking every download while one agent tab happens to be open.
    const tabs = await this.#chrome.tabs.query({}).catch(() => null);
    if (!tabs) return;
    const agents = new Map();
    for (const entry of this.#sessions.values())
      if (entry.mode === 'agent') agents.set(entry.tab, entry);
    if (!agents.size) return;
    const referrerKey = downloadKey(item.referrer);
    const target = downloadOrigin(item.url) || downloadOrigin(item.finalUrl);
    const inMemory = opaqueDownload(item.url) || opaqueDownload(item.finalUrl);
    // Only an action still inside the window can explain this download. Causes of tabs that
    // have since handed off to a person are pruned by their absence from `agents`.
    const acted = new Map();
    for (const tab of tabs) {
      const entry = agents.get(tab.id);
      if (!entry) continue;
      const recent = this.#liveCauses(entry);
      if (recent.length) acted.set(entry, { tab, recent });
    }
    const claimed = [];
    for (const [entry, { tab, recent }] of acted) {
      // The request must still name the page that acted: its current document, or the link or
      // page the action targeted. Without that, a delayed or unrelated download is not ours.
      const namesPage = Boolean(referrerKey) && (referrerKey === downloadKey(tab.url) ||
        recent.some(cause => referrerKey === cause.url || referrerKey === cause.href));
      if (!namesPage) continue;
      // An agent click cannot explain a file from another site; a file the page built in memory
      // has no comparable origin, so the action itself is the evidence.
      if (!inMemory && target !== entry.origin) continue;
      claimed.push(entry);
    }
    if (claimed.length === 1) return this.#blockDownload(claimed[0], item, 'cause');
    if (claimed.length > 1) {
      // Two agent tabs acted and both requests name one of them; the source is unprovable, so
      // the person keeps the file and each session gets an audit line.
      for (const entry of claimed) this.#auditDownload(entry, item, 'ambiguous_tab');
      return;
    }
    // Nothing is proved: pass the file, and leave an audit trail when the request still names an
    // agent session's origin, so the blind spot stays visible. A person may share that origin.
    const origin = downloadOrigin(item.referrer) || target;
    if (!origin) return;
    const plausible = [...agents.values()].filter(entry => entry.origin === origin);
    if (!plausible.length) return;
    const shared = tabs.some(tab => !agents.has(tab.id) && downloadOrigin(tab.url) === origin);
    for (const entry of plausible)
      this.#auditDownload(entry, item, shared ? 'ambiguous_tab' : 'unmatched_path');
  }
  // Causes older than the window are dropped here rather than on a timer: the next action or
  // download prunes what expired, so no clock keeps a service worker alive.
  #liveCauses(entry) {
    const cutoff = Date.now() - this.#downloadCauseMs;
    const causes = entry.downloadCauses ||= [];
    while (causes.length && causes[0].at < cutoff) causes.shift();
    return causes;
  }
  // One line per click-like action: which tab acted, when, the link it targeted (same origin
  // only), and the page it was on. This is the evidence a later download is judged against.
  #recordDownloadCause(entry, { href = null, url = null } = {}) {
    const causes = this.#liveCauses(entry);
    const key = downloadKey(href);
    const link = key && downloadOrigin(key) === entry.origin ? key : null;
    const cause = { at: Date.now(), url: downloadKey(url), href: link };
    causes.push(cause);
    if (causes.length > downloadCauseLimit) causes.splice(0, causes.length - downloadCauseLimit);
    return cause;
  }
  // A click that failed started no request, so its cause must not stand for the next two seconds.
  #dropDownloadCause(entry, cause) {
    const causes = entry.downloadCauses;
    if (!causes?.length) return;
    const index = causes.lastIndexOf(cause);
    if (index >= 0) causes.splice(index, 1);
  }
  #auditDownload(entry, item, reason) {
    this.#notify(entry, { download: { action:'unattributed', origin:entry.origin,
      url:String(item.url || '').slice(0, 2_000), reason } });
  }
  async #blockDownload(entry, item, reason) {
    await this.#discardDownload(this.#chrome.downloads, item.id);
    const url = String(item.url || '').slice(0, 2_000);
    this.#notify(entry, { download: {
      action:'blocked', origin:downloadOrigin(url) || entry.origin, url, reason
    } });
    // A page-started download is a control boundary, not a failed action: hand the tab back so
    // the person decides and later agent commands get HUMAN_CONTROL instead of continuing.
    await this.#setMode(entry, 'human');
  }
  async #discardDownload(downloads, id) {
    if (!downloads) return;
    // Any of the three steps may fail on a download Chrome already finished or erased; the
    // remaining steps still matter, so each is best-effort.
    try { await downloads.cancel?.(id); } catch {}
    try { await downloads.removeFile?.(id); } catch {}
    try { await downloads.erase?.({ id }); } catch {}
  }
  #downloads(entry) {
    const downloads = this.#browser(entry).downloads;
    if (!downloads || typeof downloads.download !== 'function' || typeof downloads.search !== 'function' ||
        typeof downloads.cancel !== 'function' || typeof downloads.erase !== 'function')
      throw new TabError(codes.UNAVAILABLE,
        'Downloads are unavailable: the extension needs the "downloads" permission; update TabFerre and reload the extension, then retry');
    return downloads;
  }
  #ownedDownload(entry, downloadId) {
    if (!Number.isInteger(downloadId) || downloadId <= 0)
      throw new TabError(codes.INVALID_REQUEST, 'Invalid download id');
    const owned = this.#ownedDownloads.get(downloadId);
    if (!owned || owned.session !== entry.id)
      throw new TabError(codes.INVALID_REQUEST, 'Unknown download id');
    return owned;
  }
  #downloadView(item) {
    return { state:item.state, bytesReceived:item.bytesReceived, totalBytes:item.totalBytes,
      filename:item.filename, mime:item.mime, danger:item.danger,
      paused:Boolean(item.paused), error:item.error ?? null };
  }
  async #downloadControl(entry, action, args) {
    // These actions address an id this extension created. Ownership is the gate, so a tab
    // that was handed off can still report or clean up its own download.
    const owned = this.#ownedDownload(entry, args.downloadId);
    const downloads = this.#downloads(entry);
    const id = args.downloadId;
    if (action === 'download_status') {
      if (args.maxBytes !== undefined && (!Number.isFinite(args.maxBytes) || args.maxBytes <= 0))
        throw new TabError(codes.INVALID_REQUEST, 'Invalid maxBytes');
      const [item] = await downloads.search({ id });
      if (!item) {
        // Only a download this extension cancelled keeps reporting its observed state; a record
        // removed elsewhere (user cleared it) is gone, and the host must not wait for a timeout.
        if (owned.item?.state === 'interrupted') return this.#downloadView(owned.item);
        throw new TabError(codes.ACTION_FAILED, 'Download record no longer exists');
      }
      owned.item = item;
      const limit = args.maxBytes;
      if (Number.isFinite(limit) && (Number(item.totalBytes) > limit || Number(item.bytesReceived) > limit)) {
        await this.#discardDownload(downloads, id);
        owned.item = { ...item, state:'interrupted', error:'USER_CANCELED' };
        return this.#downloadView(owned.item);
      }
      return this.#downloadView(item);
    }
    if (action === 'download_cancel') {
      await this.#discardDownload(downloads, id);
      this.#ownedDownloads.delete(id);
      return { downloadId:id };
    }
    if (args.removeFile !== undefined && typeof args.removeFile !== 'boolean')
      throw new TabError(codes.INVALID_REQUEST, 'Invalid removeFile');
    // A release usually follows a completed download; cancel is harmless then, and keeps an
    // active download from being erased mid-write if the host gives up early.
    try { await downloads.cancel?.(id); } catch {}
    if (args.removeFile) { try { await downloads.removeFile(id); } catch {} }
    try { await downloads.erase({ id }); } catch {}
    this.#ownedDownloads.delete(id);
    return { downloadId:id };
  }
  async #download(entry, args) {
    const downloads = this.#downloads(entry);
    if (typeof args.ref !== 'string' || !args.ref)
      throw new TabError(codes.INVALID_REQUEST, 'Download requires a ref');
    if (args.name !== undefined && (typeof args.name !== 'string' || !args.name || args.name.length > 200 ||
        /[\\/\u0000-\u001f]/.test(args.name) || args.name === '.' || args.name === '..' || /[. ]$/.test(args.name)))
      throw new TabError(codes.INVALID_REQUEST, 'Invalid download name');
    const page = await this.#page(entry);
    const href = await page.get(await this.#identity(entry), { kind:'attr', ref:args.ref, attribute:'href' });
    if (!href?.value) throw new TabError(codes.INVALID_REQUEST, 'Download requires a link with an href');
    if (href.value.length > 2048) throw new TabError(codes.INVALID_REQUEST, 'Download URL is too long');
    let target;
    try { target = new URL(href.value); }
    catch { throw new TabError(codes.INVALID_REQUEST, 'Download requires a valid absolute URL'); }
    if (target.protocol !== 'http:' && target.protocol !== 'https:')
      throw new TabError(codes.INVALID_REQUEST, 'Downloads require an http(s) URL');
    if (target.origin !== entry.origin)
      throw new TabError(codes.ORIGIN_MISMATCH, 'Download URL leaves the session origin');
    this.#dispatch(entry.id);
    const downloadId = await downloads.download({ url:target.href,
      ...(args.name !== undefined ? { filename:args.name } : {}), conflictAction:'uniquify', saveAs:false });
    if (!Number.isInteger(downloadId) || downloadId <= 0)
      throw new TabError(codes.ACTION_FAILED, 'Chrome did not return a download id');
    this.#ownedDownloads.set(downloadId, { session:entry.id, item:null });
    return { downloadId };
  }
  async #syncGroup(value) {
    const groupId = typeof value === 'number' ? value : value?.group;
    if (!Number.isInteger(groupId) || groupId < 0) { await this.#updateBadge(); return; }
    await this.#serial(`group-state:${groupId}`, async () => {
      const chrome = this.#chrome;
      if (!chrome.tabGroups?.get || !chrome.tabGroups?.update) return;
      const group = await chrome.tabGroups.get(groupId).catch(() => null);
      if (!group) { this.#groupState.delete(groupId); return; }
      const human = [...this.#sessions.values()].some(entry => entry.group === groupId && entry.mode === 'human');
      const state = this.#groupState.get(groupId);
      if (human) {
        if (state) return;
        const name = groupName(group.title) || 'TabFerre';
        const warned = groupWarned(group.title);
        this.#groupState.set(groupId, {
          title: warned ? `✨️ ${name}` : (group.title || `✨️ ${name}`),
          color: warned ? 'green' : (group.color || 'green'),
          collapsed: warned ? true : group.collapsed === true
        });
        const marked = await editTabs(() => chrome.tabGroups.update(groupId, {
          title: groupWarning(chrome, name), color: 'orange', collapsed: false
        })).then(() => true, () => false);
        if (!marked) this.#groupState.delete(groupId);
        return;
      }
      if (!state) return;
      const current = await chrome.tabGroups.get(groupId).catch(() => null);
      if (!current) { this.#groupState.delete(groupId); return; }
      const patch = {};
      if (current.title === groupWarning(chrome, groupName(state.title) || 'TabFerre')) patch.title = state.title;
      if (current.color === 'orange') patch.color = state.color;
      if (state.collapsed && current.collapsed === false) patch.collapsed = true;
      if (!Object.keys(patch).length) { this.#groupState.delete(groupId); return; }
      const restored = await editTabs(() => chrome.tabGroups.update(groupId, patch)).then(() => true, () => false);
      if (restored) this.#groupState.delete(groupId);
    }).catch(() => {});
    await this.#updateBadge().catch(() => {});
  }

  async #updateBadge() {
    const chrome = this.#chrome;
    if (!chrome.action?.setBadgeText) return;
    await this.#serial('badge', async () => {
      const count = [...this.#sessions.values()].filter(entry => entry.mode === 'human').length;
      const title = count
        ? localized(chrome, 'groupNeedsHumanBadgeTitle', 'A TabFerre tab needs you')
        : localized(chrome, 'actionTitle', 'TabFerre settings');
      await Promise.allSettled([
        chrome.action.setBadgeBackgroundColor?.({ color: '#F59E0B' }),
        chrome.action.setBadgeText?.({ text: count ? '✋' : '' }),
        chrome.action.setTitle?.({ title })
      ]);
    }).catch(() => {});
  }

  async #allowed(origin, chrome = this.#chrome) {
    const url = new URL(origin);
    if (!await chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] })) {
      let hint = 'Set Site access to "On all sites" in the Chrome extension details, then retry.';
      try { hint = chrome.i18n?.getMessage('permissionSiteAccess') || hint; } catch {}
      throw new TabError(codes.PERMISSION_REQUIRED, hint);
    }
  }
  async #scope(entry) {
    await this.#allowed(entry.origin, this.#browser(entry));
    const tab = await this.#browser(entry).tabs.get(entry.tab);
    if (tab.pendingUrl || !tab.url || tab.url === 'about:blank') throw new TabError(codes.DOCUMENT_LOADING, 'Document loading; request a fresh snapshot');
    if (new URL(tab.url).origin !== entry.origin)
      throw new TabError(codes.ORIGIN_MISMATCH,
        `Tab left its session origin (${entry.origin} → ${new URL(tab.url).origin}); wait for it to return or open the destination in a new session`);
    return tab;
  }
  async #message(entry, action, args = {}, cleanup = false) {
    const send = chrome => chrome.tabs.sendMessage(entry.tab,
      { type: 'page', origin: entry.origin, session: entry.id, action, args }, { frameId: 0 });
    const command = this.#commands.get(entry.id);
    const result = await (cleanup && command
      ? command.cleanup(() => send(this.#chrome))
      : send(this.#browser(entry)));
    if (!result || result.error) throw new Error(result?.error || 'No response from page');
    return result.value;
  }
  async #install(entry, announce = false) {
    await this.#scope(entry);
    await this.#browser(entry).scripting.executeScript({ target: { tabId: entry.tab }, files: ['page.js'], injectImmediately: true });
    const result = await this.#message(entry, 'control', { mode: entry.mode, announce });
    if (entry.mode === 'agent' && entry.attached) await this.#applySettings(entry);
    return result;
  }
  async #detach(entry, strict = false) {
    entry.page = undefined;
    entry.diagnostics = false;
    if (!entry.attached) return;
    entry.attached = false;
    entry.appliedMode = undefined;
    entry.woken = false;
    try { await this.#browser(entry).debugger.detach({ tabId: entry.tab }); }
    catch (error) {
      if (strict) { entry.attached = true; throw error; }
    }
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
    const chrome = this.#browser(entry);
    const target = { tabId: entry.tab };
    if (!entry.attached) {
      await this.#commands.get(entry.id).acquire(
        () => this.#chrome.debugger.attach(target, '1.3'),
        () => entry.attached ? undefined : this.#chrome.debugger.detach(target)
      );
      entry.attached = true;
      // The new attachment owns the tab from here; a detach reported earlier says nothing
      // about it. A detach that happens after this point records itself again.
      entry.detached = undefined;
      entry.appliedMode = undefined;
      await Promise.allSettled([
        chrome.debugger.sendCommand(target, 'Page.enable'),
        chrome.debugger.sendCommand(target, 'Network.enable')
      ]);
      await this.#applySettings(entry);
    }
    entry.page ||= new NativePage(
      (method, args = {}) => this.#send(entry, method, args),
      identity => this.#verify(entry, identity),
      entry.origin,
      { inputMs: this.#timeouts.input, input:this.#inputs(entry), rhythm:this.#rhythm(entry, 'pointer') }
    );
    return entry.page;
  }
  // The active page's URL, read from the tab itself so an in-page (pushState) navigation is
  // included. A missing tab just leaves the cause without a page name.
  async #tabUrl(entry) {
    const tab = await this.#browser(entry).tabs.get(entry.tab).catch(() => null);
    return tab?.url || null;
  }
  // A session pins its rhythm to one seed, so a run can be replayed event for event. Each
  // stream derives its own generator from the session seed: pointer and keyboard draws stay
  // independent, and a different stream cannot shift the other's sequence.
  #rhythm(entry, stream) {
    const key = `rhythm:${stream}`;
    entry[key] ||= createRhythm({ seed:`${entry.rhythmSeed}:${stream}` });
    return entry[key];
  }
  async #send(entry, method, args = {}) {
    return this.#browser(entry).debugger.sendCommand({ tabId:entry.tab }, method, args);
  }
  // A native input dispatch can wait on a renderer that never acknowledges it. Bound each
  // event so one stalled pointer or key does not consume the whole command deadline.
  #inputs(entry) {
    entry.input ||= new NativeInput((method, args) => this.#send(entry, method, args), {
      timeoutMs:this.#timeouts.input, pause:milliseconds => this.#pause(entry, milliseconds),
      rhythm:this.#rhythm(entry, 'keyboard'), natural:isHighRisk(entry.origin)
    });
    return entry.input;
  }
  #input(entry, method, args, timeoutMs) {
    return this.#inputs(entry).dispatch(method, args, timeoutMs);
  }
  // page.js cancels trusted input while the agent owns the page so a human cannot interfere.
  // Commands that inject native input open a short window so their own events get through.
  async #withInput(entry, work) {
    const input = crypto.randomUUID();
    await this.#message(entry, 'input-start', { ms: 60_000, input }).catch(() => {});
    try { return await work(); }
    finally { await this.#message(entry, 'input-end', { input }, true).catch(() => {}); }
  }
  // A renderer blocked on a JavaScript dialog cannot answer the CDP or page message an
  // action is waiting for; race the work against the dialog event so the action reports the
  // dialog at once instead of running out the command deadline.
  async #raceDialog(entry, work) {
    if (entry.dialog) throw dialogOpened;
    const waiters = entry.dialogWaiters ||= new Set();
    let watcher;
    const opened = new Promise((_, reject) => {
      watcher = () => reject(dialogOpened);
      waiters.add(watcher);
    });
    try { return await Promise.race([work(), opened]); }
    finally { if (watcher) waiters.delete(watcher); }
  }
  #dialogOutcome(identity) {
    return { settled:false, document: identity?.document ?? null, readyState:null, dialog:true };
  }
  // Apply one keep-live mode to an already attached tab. This never attaches: idle applies
  // must not turn a plain throttled open into a debugger session. Strict applies surface
  // failures so keep_live can roll back; best-effort applies swallow them.
  async #applyMode(entry, mode, { strict = false, force = false, raw = false } = {}) {
    if (!entry.attached) return false;
    const target = normalizeKeepLiveMode(mode);
    if (!strict && !force && entry.appliedMode === target) return true;
    const send = raw
      ? (method, args) => this.#rawSend(entry, method, args)
      : (method, args) => this.#send(entry, method, args);
    const active = async () => {
      const tab = raw
        ? await this.#bounded(() => this.#chrome.tabs.get(entry.tab))
        : await this.#browser(entry).tabs.get(entry.tab);
      return tab?.active === true;
    };
    if (target === 'frozen' && !strict) {
      let isActive;
      try { isActive = await active(); }
      catch (error) {
        entry.appliedMode = null;
        return false;
      }
      if (isActive) {
        entry.appliedMode = null;
        return true;
      }
    }
    entry.appliedMode = null;
    try {
      if (target === 'frozen') {
        await send('Emulation.setFocusEmulationEnabled', { enabled:false });
        // Narrow the race where the person activates the tab between the pre-check and the
        // freeze: freeze itself would hide a visible page, so re-check immediately before it.
        if (strict && await active())
          throw new TabError(codes.CONFLICT, 'Cannot freeze the active tab');
        await send('Page.setWebLifecycleState', { state:'frozen' });
      } else if (target === 'live') {
        await send('Page.setWebLifecycleState', { state:'active' });
        await send('Emulation.setFocusEmulationEnabled', { enabled:true });
      } else {
        await send('Page.setWebLifecycleState', { state:'active' });
        await send('Emulation.setFocusEmulationEnabled', { enabled:false });
      }
      entry.appliedMode = target;
      return true;
    } catch (error) {
      entry.appliedMode = null;
      if (strict) throw error;
      return false;
    }
  }
  #bounded(work, ms = 2_000) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('CDP timeout')), ms);
    });
    return Promise.race([Promise.resolve().then(work), timeout])
      .finally(() => clearTimeout(timer));
  }
  #rawSend(entry, method, args = {}) {
    return this.#bounded(() =>
      this.#chrome.debugger.sendCommand({ tabId:entry.tab }, method, args));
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
      await this.#message(entry, 'capture-end', { capture: hidden.capture }, true).catch(() => {});
    }
  }
  async #setMode(entry, next, { strict = false } = {}) {
    if (next === 'agent') {
      await this.#scope(entry);
      if (!this.#connection.connected()) throw new Error('Host is offline');
    }
    const changed = entry.mode !== next;
    entry.mode = next;
    try {
      if (next === 'human') {
        // A frozen renderer cannot answer the control message; detaching already stopped
        // agent automation and the page stays frozen for the human to activate.
        const frozen = entry.appliedMode === 'frozen';
        await this.#releaseFocus(entry);
        await this.#detach(entry, strict);
        if (!frozen) {
          try { await this.#message(entry, 'control', { mode: 'human', announce:changed }); } catch { await this.#install(entry, changed); }
        }
      } else {
        // Resuming a frozen session must not touch the still-frozen renderer before wake.
        // The next command installs page.js after waking it; the saved mode is applied here
        // only when the tab is attached.
        if (entry.keepLiveMode !== 'frozen') await this.#install(entry);
        await this.#applyMode(entry, entry.keepLiveMode, { strict:false });
      }
    } catch (error) {
      entry.mode = 'human';
      if (next === 'agent' || strict) {
        this.#scheduleTitle(entry);
        await this.#save(entry, true);
        this.#notify(entry);
        throw error;
      }
    }
    this.#scheduleTitle(entry);
    await this.#save(entry, true);
    this.#notify(entry);
    const command = this.#commands.get(entry.id);
    await (command ? command.call(() => this.#syncGroup(entry)) : this.#syncGroup(entry)).catch(() => {});
    return { mode: entry.mode };
  }
  async #open(id, args) {
    const chrome = this.#browser({ id }), target = new URL(args.url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new TabError(codes.INVALID_REQUEST, 'HTTP(S) URL required');
    if (args.keepLive !== undefined && args.keepLiveMode !== undefined)
      throw new TabError(codes.INVALID_REQUEST, 'open accepts keepLive or keepLiveMode, not both');
    if (args.keepLiveMode !== undefined && !keepLiveModes.has(args.keepLiveMode))
      throw new TabError(codes.INVALID_REQUEST, 'Invalid keepLiveMode');
    await this.#allowed(target.origin, chrome);
    if (this.#sessions.has(id)) throw new TabError(codes.CONFLICT, 'Duplicate session');
    const groupKey = typeof args.group === 'string' ? args.group : '';
    const named = typeof args.title === 'string' && args.title ? args.title : 'TabFerre 👉';
    const groupTitle = /^✨/.test(named) ? named : `✨️ ${named}`;
    const keepLiveMode = normalizeKeepLiveMode(args.keepLiveMode, Boolean(args.keepLive));
    const keepLive = keepLiveMode === 'live';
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
    const command = this.#commands.get(id);
    // Creating the tab is the dispatch: after this the user can see it, and a retry would
    // leave an orphan behind even if the following steps failed.
    command.dispatch();
    const tab = await editTabs(() => command.acquire(
      () => this.#chrome.tabs.create({ windowId: window.id, url: 'about:blank', active: false }),
      created => this.#chrome.tabs.remove(created.id)
    ));
    const entry = { id, tab: tab.id, origin: target.origin, mode: 'agent', groupKey, keepLiveMode, keepLive,
      appliedMode:undefined, woken:false, dialog:null,
      titleOriginal: '', titleSeq: 0,
      rhythmSeed: Number.isInteger(args.seed) ? args.seed : (typeof args.seed === 'string' && args.seed ? args.seed : randomSeed()),
      // Click-like actions this tab took, newest last: the causal evidence for a download.
      downloadCauses:[],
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
      await this.#save(entry);
      await this.#syncGroup(entry).catch(() => {});
      // A live tab enters foreground rhythm before navigation; frozen waits for load complete;
      // a child opened from an existing page carries that page as its referrer and navigates
      // through CDP. Plain throttled opens stay unattached (no debugger at all).
      let navigated = false;
      const preAttach = keepLiveMode === 'live' || keepLiveMode === 'frozen' || Boolean(referrer);
      if (preAttach) {
        let attached = false;
        try { await this.#page(entry); attached = true; } catch {}
        if (attached && keepLiveMode === 'live')
          await this.#applyMode(entry, 'live', { strict:false });
        if (referrer) {
          try {
            await this.#send(entry, 'Page.navigate', { url: target.href, referrer });
            navigated = true;
          } catch {}
        }
      }
      if (!navigated) await editTabs(() => chrome.tabs.update(tab.id, { url: target.href, active: false }));
      return { mode: 'agent', windowId: window.id, groupId: entry.group,
        keepLive: entry.keepLiveMode === 'live', keepLiveMode: entry.keepLiveMode };
    } catch (error) {
      this.#forget(entry);
      await this.#save(entry, true).catch(() => {});
      const remove = () => this.#chrome.tabs.remove(tab.id);
      await (this.#commands.get(id)?.cleanup(remove) || remove()).catch(() => {});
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
      this.#dispatch(entry.id);
      await this.#send(entry, 'Page.reload', { ignoreCache:false });
      // Redundant with Page.frameNavigated, but navigation events may race the next command.
      page.invalidateFrames();
      return { ok:true, url:(await this.#browser(entry).tabs.get(entry.tab))?.url || null };
    }
    const history = await this.#send(entry, 'Page.getNavigationHistory');
    const entries = history?.entries || [], index = history?.currentIndex ?? entries.length - 1;
    const targetIndex = action === 'back' ? index - 1 : index + 1;
    const target = entries[targetIndex];
    if (!target) throw new Error(`No ${action} history entry`);
    if (new URL(target.url).origin !== entry.origin) throw new TabError(codes.ORIGIN_MISMATCH, `Navigation ${action} would leave the session origin`);
    this.#dispatch(entry.id);
    await this.#send(entry, 'Page.navigateToHistoryEntry', { entryId:target.id });
    page.invalidateFrames();
    return { ok:true, url:target.url };
  }
  async #wait(entry, identity, args) {
    const condition = args.condition;
    const timeout = Math.max(100, Math.min(Number(args.timeout) || 8_000, 20_000));
    const deadline = Date.now() + timeout;
    const pattern = value => {
      if (typeof args.value !== 'string' || !args.value) return true;
      return matchesPattern(String(value), args.value);
    };
    let lastError;
    while (Date.now() <= deadline) {
      try {
        const page = await this.#page(entry);
        if (condition === 'time') {
          const elapsed = Math.min(Number(args.value), timeout);
          await this.#pause(entry, elapsed);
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
      } catch (error) {
        if (codeFor(error) !== codes.DOCUMENT_LOADING) throw error;
        lastError = error;
      }
      await this.#pause(entry, Math.min(250, Math.max(1, deadline - Date.now())));
    }
    throw new TabError(codes.WAIT_TIMEOUT, `Wait for ${condition} timed out${lastError ? `: ${lastError.message}` : ''}`);
  }
  // The document token is the cheapest identity probe; unlike #identity it never injects, so a
  // click that navigated cannot re-install the old scripts into the new document.
  async #documentToken(entry) {
    try { return (await this.#message(entry, 'document'))?.document || null; }
    catch { return null; }
  }
  async #pageState(entry) {
    try { return await this.#message(entry, 'state'); }
    catch (error) {
      if ([codes.ORIGIN_MISMATCH, codes.NO_SUCH_TAB, codes.HUMAN_CONTROL].includes(error?.code)) throw error;
    }
    // A commit replaced the content script. Install on the new document so this poll reports
    // its token instead of waiting out the deadline; a document still loading retries later.
    await this.#install(entry);
    return this.#message(entry, 'state');
  }
  #dropInflight(entry, stale) {
    if (!entry.inflight?.size) return;
    for (const [requestId, info] of entry.inflight) if (stale(info)) entry.inflight.delete(requestId);
  }
  // An action returns only once its page has stopped moving: the top document is complete,
  // no request is in flight, and neither navigation nor network activity happened inside the
  // quiet window. Without this, the click's result describes the old document and the next
  // `snapshot --since` is stale. `before` is the token the action ran against.
  async #settle(entry, before, args = {}) {
    const quiet = settleDefaults.quiet;
    const requested = Math.max(100, Math.min(Number(args.settleTimeout) || settleDefaults.timeout, 20_000));
    // Settling rides the action's command deadline; leave a slice for the response itself so a
    // slow action reports settled:false instead of turning into COMMAND_TIMEOUT.
    const command = this.#commands.get(entry.id);
    const budget = command ? command.remaining - 150 : requested;
    if (budget < 100) return { settled:false, document: before, readyState:null };
    const timeout = Math.min(requested, budget);
    const started = Date.now(), deadline = started + timeout;
    // A main-frame navigation that started but has not committed yet means the document in the
    // tab is still the old one: reporting it as the page the action landed on is wrong (N-1),
    // and a drip response that never commits must not look settled (N-2). The limit keeps a
    // cancelled navigation that missed its stop event from blocking the session forever.
    const pendingNavigation = state => {
      const since = entry.navigationPendingAt || 0;
      if (!since || state?.document !== before) return false;
      if (Date.now() - since > navigationPendingLimit) { entry.navigationPendingAt = 0; return false; }
      return true;
    };
    const status = (state, settled) => ({
      settled, document: state.document, readyState: state.readyState,
      ...(settled || !pendingNavigation(state) ? {} : { navigationPending:true })
    });
    // A poll can hang while the page is being replaced; bound it by what is left of the budget so
    // settleTimeout stays the real limit and a wedged read cannot eat the command deadline.
    const poll = async () => {
      const left = deadline - Date.now();
      if (left <= 0) throw new TabError(codes.SETTLE_TIMEOUT, `Settle timed out after ${timeout}ms`);
      let timer, abortHandler, dialogWatcher;
      const signal = command?.signal;
      const dialogWaiters = entry.dialogWaiters ||= new Set();
      try {
        const race = [this.#pageState(entry), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new TabError(codes.SETTLE_TIMEOUT,
            `Settle timed out after ${timeout}ms`)), left);
          timer?.unref?.();
        })];
        if (signal) race.push(new Promise((_, reject) => {
          abortHandler = () => reject(signal.reason);
          if (signal.aborted) abortHandler();
          else signal.addEventListener('abort', abortHandler, { once:true });
        }));
        // A renderer blocked on a dialog cannot answer the page-state message; stop the poll
        // when the dialog opens instead of waiting out the settle budget.
        race.push(new Promise((_, reject) => {
          dialogWatcher = () => reject(dialogOpened);
          if (entry.dialog) dialogWatcher();
          else dialogWaiters.add(dialogWatcher);
        }));
        return await Promise.race(race);
      } finally {
        clearTimeout(timer);
        if (abortHandler) signal.removeEventListener('abort', abortHandler);
        if (dialogWatcher) dialogWaiters.delete(dialogWatcher);
      }
    };
    let state = null;
    // Only a complete document can be reported as settled:false; an interactive one still has
    // subresources to load, so the action never saw its page finish.
    const atDeadline = () => {
      if (state?.document && state.readyState === 'complete') return status(state, false);
      throw new TabError(codes.SETTLE_TIMEOUT, `Settle timed out after ${timeout}ms`);
    };
    for (;;) {
      if (command?.signal?.aborted) throw command.signal.reason;
      // A page blocked on a JavaScript dialog is not stable; report it instead of hanging on a
      // poll the renderer cannot answer.
      if (entry.dialog) return { settled:false, document: state?.document || before,
        readyState: state?.readyState ?? null, dialog:true };
      // Checked before polling too: a report that arrived just under the deadline must not turn
      // into a timeout only because the next read had no budget left.
      if (Date.now() >= deadline) return atDeadline();
      try { state = await poll(); }
      catch (error) {
        if (error === dialogOpened) return { settled:false, document: state?.document || before,
          readyState: state?.readyState ?? null, dialog:true };
        // The tab left its origin or vanished; waiting cannot make this action settle.
        if (error?.code === codes.ORIGIN_MISMATCH || error?.code === codes.NO_SUCH_TAB)
          return { settled:false, document: before, readyState:null };
        if (error?.code === codes.SETTLE_TIMEOUT || error?.code === codes.INTERRUPTED) throw error;
        // A failed poll proves nothing about the current document, and the previous state may
        // describe the document the action left; drop it rather than report its token as the one
        // the action landed on, and keep polling until a read succeeds or the deadline hits.
        state = null;
      }
      const now = Date.now();
      if (state?.document) {
        const navigated = state.document !== before || (entry.navigationAt || 0) > started;
        const idle = (entry.inflight?.size || 0) === 0 &&
          now - Math.max(entry.navigationAt || 0, entry.lastNetworkAt || 0) >= quiet;
        // The grace window gives a navigation triggered by the action time to announce itself;
        // without it a click would settle against the document it is about to leave.
        if (!pendingNavigation(state) && idle && state.readyState === 'complete' &&
            (navigated || now - started >= settleDefaults.grace))
          return status(state, true);
      }
      if (now >= deadline) return atDeadline();
      // Sleep until the moment settle could next succeed (quiet/grace expiry) and wake early on
      // any page event. A missing event falls back to a fresh page-state read, so a document
      // that changes without CDP events only costs latency, never correctness.
      const activityAt = Math.max(entry.navigationAt || 0, entry.lastNetworkAt || 0);
      const complete = state?.document && state.readyState === 'complete';
      const navigated = Boolean(state?.document) &&
        (state.document !== before || (entry.navigationAt || 0) > started);
      let delay = 250;
      if (complete && !pendingNavigation(state) && !(entry.inflight?.size)) {
        const quietLeft = Math.max(0, quiet - (now - activityAt));
        const graceLeft = navigated ? 0 : Math.max(0, settleDefaults.grace - (now - started));
        delay = Math.max(1, quietLeft, graceLeft);
      }
      await this.#settleWait(entry, command, Math.min(delay, Math.max(1, deadline - now)));
    }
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
  async #keyboard(entry, args) {
    const humanize = args.humanize !== false;
    if (args.mode === 'inserttext') await this.#input(entry, 'Input.insertText', { text:args.text });
    else await this.#inputs(entry).type(args.text, {
      humanize, natural: args.humanize === true || (args.humanize !== false && isHighRisk(entry.origin))
    });
    return { ok:true, mode:args.mode, length:[...args.text].length, humanized:args.mode !== 'inserttext' && humanize };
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
      if (step < steps - 1) await this.#pause(entry, this.#rhythm(entry, 'scroll').uniform(25, 90));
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
      const wheel = await this.#wheel(entry, dx, dy).catch(() => null);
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
    await page.snapshot(await this.#identity(entry), false).catch(error => {
      if (codeFor(error) === codes.CHALLENGE) throw error;
    });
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
        await this.#message(entry, 'annotations-end', { annotation:annotations.annotation }, true).catch(() => {});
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
    if (['download_status','download_cancel','download_release'].includes(action))
      return this.#downloadControl(entry, action, args);
    if (action === 'handoff') {
      this.#dispatch(id);
      const result = await this.#setMode(entry, 'human');
      // The host binds the restore token to the live tab id, so it must be in the result.
      return { ...result, tabId: entry.tab };
    }
    // Taking control back is the human-initiated counterpart of handoff: it re-checks the live
    // tab and its origin before installing the agent binding again. Refs do not survive it.
    if (action === 'resume') {
      if (entry.mode !== 'human')
        throw new TabError(codes.HUMAN_CONTROL, 'Session is not under human control');
      this.#dispatch(id);
      const chrome = this.#browser(entry);
      const tab = await chrome.tabs.get(entry.tab).catch(() => null);
      if (!tab) throw new TabError(codes.NO_SUCH_TAB, 'No such managed tab');
      let current = null;
      try { current = tab.url ? new URL(tab.url).origin : null; } catch {}
      const expected = typeof args.expectOrigin === 'string' && args.expectOrigin
        ? args.expectOrigin : entry.origin;
      if (current !== entry.origin || current !== expected)
        throw new TabError(codes.ORIGIN_MISMATCH, 'Tab left its session origin; human intervention required');
      await this.#scope(entry);
      const result = await this.#setMode(entry, 'agent', { strict:true });
      return { ...result, tabId: entry.tab };
    }
    if (action === 'ungroup') {
      // Ending a round removes its Chrome group without closing pages the human has taken over.
      const chrome = this.#browser(entry);
      const group = entry.group;
      const tab = await chrome.tabs.get(entry.tab).catch(() => null);
      this.#dispatch(id);
      if (tab && tab.groupId >= 0) await editTabs(() => chrome.tabs.ungroup([entry.tab]));
      entry.group = -1;
      entry.groupKey = '';
      await this.#save(entry);
      await this.#syncGroup(group).catch(() => {});
      return { mode: entry.mode, ungrouped: true };
    }
    // Closing a tab is cleanup, not automation: a human-held tab may still be closed, which
    // is what `close --no-keep-human` promises when a round ends.
    if (entry.mode !== 'agent' && action !== 'close')
      throw new TabError(codes.HUMAN_CONTROL, 'Human has control');
    if (action === 'close') {
      const chrome = this.#browser(entry);
      this.#dispatch(id);
      await editTabs(() => chrome.tabs.remove(entry.tab));
      this.#forget(entry);
      await this.#save(entry);
      await this.#syncGroup(entry).catch(() => {});
      return { mode: 'closed' };
    }
    await this.#scope(entry);
    if (action === 'download') return this.#download(entry, args);
    if (['back','forward','reload'].includes(action)) {
      const before = await this.#documentToken(entry);
      const result = await this.#navigate(entry, action);
      return args.settle === false ? result : { ...result, ...(await this.#settle(entry, before, args)) };
    }
    if (action === 'keep_live') {
      if (args.mode !== undefined && args.enabled !== undefined)
        throw new TabError(codes.INVALID_REQUEST, 'keep_live accepts mode or enabled, not both');
      if (args.mode === undefined && args.enabled === undefined)
        throw new TabError(codes.INVALID_REQUEST, 'keep_live requires mode or enabled');
      let mode;
      if (args.mode !== undefined) {
        if (!keepLiveModes.has(args.mode))
          throw new TabError(codes.INVALID_REQUEST, 'Invalid keep_live mode');
        mode = args.mode;
      } else mode = args.enabled ? 'live' : 'throttled';
      const originMode = entry.keepLiveMode;
      if (mode === 'frozen') {
        // The active check must precede every debugger call, including attach.
        const current = await this.#browser(entry).tabs.get(entry.tab);
        if (current.active === true)
          throw new TabError(codes.CONFLICT, 'Cannot freeze the active tab');
      }
      this.#dispatch(id);
      await this.#page(entry);
      try {
        await this.#applyMode(entry, mode, { strict:true, force:true });
      } catch (error) {
        const rolled = await this.#applyMode(entry, originMode, { strict:false, force:true, raw:true });
        if (!rolled) {
          error.message = `${error.message}; rollback to ${originMode} failed`;
          error.details = { ...(error.details || {}), rollbackFailed: true };
          entry.appliedMode = undefined;
        }
        throw error;
      }
      entry.keepLiveMode = mode;
      entry.keepLive = mode === 'live';
      await this.#save(entry);
      return { keepLive: entry.keepLive, keepLiveMode: entry.keepLiveMode };
    }
    if (action === 'dialog') {
      if (args.action !== 'status') {
        this.#dispatch(id);
        await this.#page(entry);
      }
      return this.#dialog(entry, args);
    }
    if (action === 'console') { await this.#diagnostics(entry); return this.#events(entry, 'console', Boolean(args.clear)); }
    if (action === 'errors') { await this.#diagnostics(entry); return this.#events(entry, 'errors', Boolean(args.clear)); }
    if (action === 'navigate') {
      const url = new URL(args.url);
      if (url.origin !== entry.origin || url.username || url.password) throw new TabError(codes.ORIGIN_MISMATCH, 'Origin mismatch');
      const chrome = this.#browser(entry);
      const before = await this.#documentToken(entry);
      this.#dispatch(id);
      await editTabs(() => chrome.tabs.update(entry.tab, { url: url.href }));
      entry.page?.invalidateFrames();
      const result = { ok: true };
      return args.settle === false ? result : { ...result, ...(await this.#settle(entry, before, args)) };
    }
    const identity = await this.#identity(entry);
    if (action === 'wait') { this.#dispatch(id); return this.#wait(entry, identity, args); }
    if (action === 'read') { const page = await this.#page(entry); this.#dispatch(id); return page.read(identity); }
    if (action === 'extract') { const page = await this.#page(entry); this.#dispatch(id); return page.extract(identity, args); }
    if (action === 'get') { const page = await this.#page(entry); this.#dispatch(id); return page.get(identity, args); }
    if (action === 'upload') { const page = await this.#page(entry); this.#dispatch(id); return page.upload(identity, args); }
    if (action === 'is') { const page = await this.#page(entry); this.#dispatch(id); return page.is(identity, args); }
    if (action === 'find') {
      try {
        return await this.#withInput(entry, () => {
          this.#dispatch(id);
          return this.#raceDialog(entry, () => this.#find(entry, identity, args));
        });
      } catch (error) {
        if (error === dialogOpened) return this.#dialogOutcome(identity);
        throw error;
      }
    }
    if (action === 'press') {
      await this.#page(entry);
      // Enter can submit a form or follow a focused link, which may start a download; record the
      // action before the key so a later onCreated knows which tab acted.
      const cause = pressesEnter(args.key)
        ? this.#recordDownloadCause(entry, { url: await this.#tabUrl(entry) }) : null;
      try {
        const result = await this.#withInput(entry, () => {
          this.#dispatch(id);
          return this.#raceDialog(entry, () => this.#inputs(entry).press(args.key, { natural: isHighRisk(entry.origin) }));
        });
        return args.settle === false ? result : { ...result, ...(await this.#settle(entry, identity.document, args)) };
      } catch (error) {
        if (cause) this.#dropDownloadCause(entry, cause);
        if (error === dialogOpened) return this.#dialogOutcome(identity);
        throw error;
      }
    }
    if (action === 'keyboard') {
      await this.#page(entry);
      try {
        const result = await this.#withInput(entry, () => {
          this.#dispatch(id);
          return this.#raceDialog(entry, () => this.#keyboard(entry, args));
        });
        return args.settle === false ? result : { ...result, ...(await this.#settle(entry, identity.document, args)) };
      } catch (error) {
        if (error === dialogOpened) return this.#dialogOutcome(identity);
        throw error;
      }
    }
    if (action === 'mouse') {
      await this.#page(entry);
      try {
        return await this.#withInput(entry, () => {
          this.#dispatch(id);
          return this.#raceDialog(entry, () => this.#mouse(entry, args));
        });
      } catch (error) {
        if (error === dialogOpened) return this.#dialogOutcome(identity);
        throw error;
      }
    }
    if (action === 'set') { this.#dispatch(id); return this.#set(entry, args); }
    if (action === 'pdf') { await this.#page(entry); this.#dispatch(id); return this.#pdf(entry, identity); }
    if (action === 'screenshot') { await this.#page(entry); this.#dispatch(id); return this.#capture(entry, identity, args); }
    if (action === 'scroll') {
      try {
        return await this.#withInput(entry, () => {
          this.#dispatch(id);
          return this.#raceDialog(entry, () => this.#scroll(entry, args));
        });
      } catch (error) {
        if (error === dialogOpened) return this.#dialogOutcome(identity);
        throw error;
      }
    }
    const page = await this.#page(entry);
    if (action === 'login') { this.#dispatch(id); return page.login(identity); }
    if (action === 'login_state') { this.#dispatch(id); return page.loginState(identity, args); }
    if (action === 'snapshot') {
      this.#dispatch(id);
      return this.#withoutControls(entry, identity, () => page.snapshot(identity, true, args));
    }
    if (action === 'frame_main' && typeof page.frame === 'function') { this.#dispatch(id); return page.frame(identity, { main:true }); }
    if (action === 'frame' && typeof page.frame === 'function') { this.#dispatch(id); return page.frame(identity, args); }
    if (action === 'click' && args.new_tab) {
      const href = await page.get(identity, { kind:'attr', ref:args.ref, attribute:'href' });
      if (!href?.value) throw new TabError(codes.INVALID_REQUEST, 'New-tab click requires a link with an href');
      const target = new URL(href.value);
      if (target.origin !== entry.origin) throw new TabError(codes.ORIGIN_MISMATCH, 'New-tab link leaves the session origin');
      const download = await page.get(identity, { kind:'attr', ref:args.ref, attribute:'download' }).catch(() => null);
      if (download?.value !== null) throw new TabError(codes.HUMAN_CONTROL, 'Downloads require human control');
      const current = await page.get(identity, { kind:'url' }).catch(error => {
        if (codeFor(error) === codes.CHALLENGE) throw error;
        return null;
      });
      let referrer = current?.value;
      try { if (new URL(referrer).origin !== entry.origin) referrer = `${entry.origin}/`; }
      catch { referrer = `${entry.origin}/`; }
      return { newTabUrl:target.href, referrer };
    }
    if (action === 'secret_fill') {
      const token = typeof args.fillToken === 'string' ? args.fillToken : '';
      if (!token) throw new TabError(codes.AUTH_TOKEN_EXPIRED, 'Missing one-time fill token');
      const stamp = Date.now();
      // Judge the presented token before pruning anything: an expired token must fail as
      // invalid, not be deleted and then mistaken for a brand-new one (which would fill twice).
      const known = this.#fillTokens.get(token);
      if (known && known.expiresAt <= stamp) {
        this.#fillTokens.delete(token);
        throw new TabError(codes.AUTH_TOKEN_EXPIRED, 'Fill token has expired');
      }
      for (const [key, entry] of this.#fillTokens)
        if (entry.expiresAt <= stamp) this.#fillTokens.delete(key);
      if (known && known.session === id)
        throw new TabError(codes.AUTH_TOKEN_EXPIRED, 'Fill token was already used');
      if (known) throw new TabError(codes.AUTH_TOKEN_EXPIRED, 'Fill token belongs to another session');
      this.#fillTokens.set(token, { session: id, expiresAt: stamp + 30_000 });
      // The entry stays until its TTL so a replay inside the window is refused, not silently
      // treated as a fresh token; expired entries are pruned by the next fill.
      return this.#withInput(entry, () => { this.#dispatch(id); return page.secretFill(identity, args); });
    }
    if (!elementActions.has(action)) throw new TabError(codes.UNKNOWN_ACTION, 'Unknown tab action');
    const settle = args.settle !== false && settleActions.has(action);
    // A click can start a download from a link or from script. Record the action and the page it
    // happened on before dispatching it; the link, when there is one, sharpens the match. A click
    // that fails leaves no cause behind.
    let cause = null;
    if (downloadsCausedBy.has(action)) {
      const href = await page.get(identity, { kind:'attr', ref:args.ref, attribute:'href' })
        .then(found => found?.value).catch(() => null);
      cause = this.#recordDownloadCause(entry, { href, url: await this.#tabUrl(entry) });
    }
    try {
      const act = () => this.#withInput(entry, () => {
        this.#dispatch(id);
        return this.#raceDialog(entry, () => action === 'click'
          ? this.#withoutControls(entry, identity, () => page.act(identity, action, args, { settle }))
          : page.act(identity, action, args, { settle }));
      });
      const result = await act();
      return settle ? { ...result, ...(await this.#settle(entry, identity.document, args)) } : result;
    } catch (error) {
      if (cause) this.#dropDownloadCause(entry, cause);
      if (error === dialogOpened) return this.#dialogOutcome(identity);
      throw error;
    }
  }
}
