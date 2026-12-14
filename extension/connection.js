import { ManagedTabs } from './managed-tabs.js';
import { codes, codeFor } from './errors.js';
import { protocolVersion } from './protocol.js';

// Native messaging delivers results from the extension to the host, the direction Chrome allows
// to grow to 64 MB. Keep a defensive cap so a runaway snapshot still becomes a typed error.
const maxResultBytes = 32 * 1024 * 1024;
const encoder = new TextEncoder();
function nativeResult(id, value, limit = maxResultBytes) {
  const body = { type: 'result', id, value };
  if (encoder.encode(JSON.stringify(body)).byteLength <= limit) return body;
  return {
    type: 'result', id, code: codes.RESULT_TOO_LARGE,
    error: 'Result too large; use a viewport screenshot, JPEG, or lower quality'
  };
}

const retryDelays = [2000, 5000, 10000, 30000];
const missingHost = /not found|forbidden|access to the specified native messaging host/i;

// Chrome owns the native host: the extension connects to it by name, and the host process exits
// when this port closes. Reconnect with backoff if Chrome or the host restarts.
export function connectExtension(chrome, {
  hostName = 'com.tabferre.host', commandTimeouts, timers = globalThis
} = {}) {
  let port, connected = false, closed = false, opening, ping, retryTimer, retryStep = 0;
  const localized = (key, fallback) => {
    try { return chrome.i18n?.getMessage(key) || fallback; } catch { return fallback; }
  };
  let hint = localized('connectionConnecting', 'Connecting to the local service; if the native host is missing, run tab-ferre setup.');
  const version = chrome.runtime.getManifest?.()?.version || '0.0.0';
  const emit = value => {
    try { port?.postMessage(value); } catch {}
  };
  const tabs = new ManagedTabs(chrome, {
    notify: emit, connected: () => connected
  }, { timeouts: commandTimeouts });

  const retry = () => {
    if (closed || port) return;
    timers.clearTimeout(retryTimer);
    retryTimer = timers.setTimeout(connect, retryDelays[Math.min(retryStep, retryDelays.length - 1)]);
    retryStep += 1;
  };

  async function execute(message) {
    try {
      const value = await tabs.execute(message.session, message.action, message.args);
      if (port) port.postMessage(nativeResult(message.id, value));
    } catch (error) {
      if (port) port.postMessage({
        type: 'result', id: message.id, error: error.message, code: codeFor(error),
        // Protocol details such as a challenge tier/kinds ride with the error; the host
        // redacts them again before they reach a client.
        ...(error?.details !== undefined ? { details: error.details } : {}),
        // Present only when the extension knows: absent means the action's fate is unknown,
        // and the host keeps that conservative rather than guessing it was safe to retry.
        ...(typeof error?.dispatched === 'boolean' ? { dispatched: error.dispatched } : {})
      });
    }
  }

  function receive(message) {
    if (!message || typeof message !== 'object') return;
    // A ready frame without a matching protocol is refused too: releases before negotiation
    // sent no protocol, and on protocol 2 those must not be treated as connected.
    if (message.type === 'incompatible' || (message.type === 'ready' && message.protocol !== protocolVersion)) {
      connected = false;
      timers.clearTimeout(opening);
      hint = localized('connectionIncompatible', 'The extension and local program are incompatible; ask your agent to update TabFerre.');
      return;
    }
    if (message.type === 'ready') {
      connected = true;
      retryStep = 0;
      timers.clearTimeout(opening);
      timers.clearTimeout(retryTimer);
      timers.clearInterval(ping);
      ping = timers.setInterval(() => emit({ type: 'ping' }), 18000);
      hint = localized('connectionConnected', 'Connected to the local service');
      return;
    }
    if (message.type !== 'command') return;
    void execute(message);
  }

  async function connect() {
    if (closed || port) return;
    let peer;
    try { peer = chrome.runtime.connectNative(hostName); }
    catch (error) { hint = error.message; retry(); return; }
    port = peer;
    opening = timers.setTimeout(() => {
      if (port !== peer) return;
      port = undefined;
      try { peer.disconnect(); } catch {}
      retry();
    }, 10000);
    peer.onMessage.addListener(message => { if (port === peer) receive(message); });
    peer.onDisconnect.addListener(() => {
      if (port !== peer) return;
      port = undefined;
      connected = false;
      timers.clearTimeout(opening);
      timers.clearInterval(ping);
      // Reading lastError also silences Chrome's unchecked-error warning.
      const error = chrome.runtime.lastError;
      tabs.handoffAll().catch(() => {});
      hint = error && missingHost.test(error.message)
        ? localized('connectionMissingHost', 'Native host missing or unauthorized; run npx tab-ferre setup and reload the extension.')
        : localized('connectionDisconnected', 'The local service disconnected; reconnecting.');
      retry();
    });
    let inventory = [];
    try { inventory = await tabs.inventory(); } catch {}
    if (port !== peer) return;
    try { peer.postMessage({ type: 'hello', version, protocol: protocolVersion, sessions: inventory }); }
    catch { peer.disconnect(); }
  }

  const onMessage = (message, sender, respond) => {
    const process = async () => {
      if (sender.id !== chrome.runtime.id) throw new Error('Unexpected sender');
      if (sender.url === chrome.runtime.getURL('options.html') && message.type === 'status')
        return { connected, hint };
      if (message?.type === 'title-changed') return { updated: await tabs.updateTitle(message, sender) };
      return tabs.switchControl(message, sender);
    };
    process().then(respond, error => respond({ error: error.message, code: codeFor(error) }));
    return true;
  };
  chrome.runtime.onMessage.addListener(onMessage);

  const onAlarm = alarm => { if (alarm.name === 'connect') void connect(); };
  chrome.alarms.onAlarm.addListener(onAlarm);
  chrome.alarms.create('connect', { periodInMinutes: 0.5 });
  void connect();

  return {
    async close() {
      closed = true;
      connected = false;
      timers.clearTimeout(retryTimer);
      timers.clearTimeout(opening);
      timers.clearInterval(ping);
      chrome.runtime.onMessage.removeListener?.(onMessage);
      chrome.alarms.onAlarm.removeListener?.(onAlarm);
      if (port) { try { port.disconnect(); } catch {} port = undefined; }
      tabs.handoffAll().catch(() => {});
    }
  };
}
