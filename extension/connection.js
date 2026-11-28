import { ManagedTabs } from './managed-tabs.js';
import { codes, codeFor } from './errors.js';

// The WebSocket frame cap is 4 MB. Check the encoded result first so an oversized screenshot
// or PDF fails as a normal action error instead of silently dropping the whole bridge.
const maxResultBytes = 3_800_000;
const encoder = new TextEncoder();
export function frameResult(id, value, limit = maxResultBytes) {
  const text = JSON.stringify({ type: 'result', id, value });
  if (encoder.encode(text).byteLength > limit) {
    return JSON.stringify({
      type: 'result', id, code: codes.RESULT_TOO_LARGE,
      error: 'Result too large; use a viewport screenshot, JPEG, or lower quality'
    });
  }
  return text;
}
function sendResult(peer, id, value) {
  peer.send(frameResult(id, value));
}

export function connectExtension(chrome, {
  WebSocket = globalThis.WebSocket, fetch = globalThis.fetch, timers = globalThis, commandTimeouts
} = {}) {
  let socket, connecting = false, connected = false, rejectedKey, ping, closed = false, retryTimer, retryStep = 0;
  const version = chrome.runtime.getManifest?.()?.version || '0.0.0';
  let hint = '首次使用请运行 npm start，加载终端显示的扩展目录。';
  const emit = value => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); };
  const tabs = new ManagedTabs(chrome, {
    notify: emit, connected: () => socket?.readyState === WebSocket.OPEN
  }, { timeouts: commandTimeouts });
  function endpoint(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid daemon port');
    return `ws://127.0.0.1:${port}/bridge`;
  }
  function enroll(port, code) {
    return new Promise((resolve, reject) => {
      const peer = new WebSocket(endpoint(port));
      const timer = timers.setTimeout(() => peer.close(), 4500);
      peer.onopen = () => peer.send(JSON.stringify({ type: 'enroll', code }));
      peer.onmessage = async event => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type !== 'paired' || typeof msg.key !== 'string') throw new Error('Unexpected enrollment response');
          peer.onclose = null;
          timers.clearTimeout(timer);
          await chrome.storage.local.set({ config: { port, key: msg.key } });
          resolve();
        } catch (error) { reject(error); }
        finally { timers.clearTimeout(timer); peer.close(); }
      };
      peer.onerror = () => reject(new Error('Cannot reach local daemon'));
      peer.onclose = event => { timers.clearTimeout(timer); reject(new Error(event.reason || 'Enrollment failed')); };
    });
  }
  // One pending retry at a time; each failed attempt backs off so an offline daemon is not polled every few seconds.
  const retryDelays = [2000, 5000, 10000, 30000];
  const retry = () => {
    if (closed) return;
    timers.clearTimeout(retryTimer);
    retryTimer = timers.setTimeout(connect, retryDelays[Math.min(retryStep, retryDelays.length - 1)]);
    retryStep += 1;
  };
  async function connect() {
    if (closed || connecting) return;
    if (socket) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) return;
      socket.onclose = null;
      socket = null;
    }
    connecting = true;
    try {
      const inventory = await tabs.inventory();
      let { config } = await chrome.storage.local.get('config');
      const response = await fetch(chrome.runtime.getURL('setup.json'), { cache: 'no-store' });
      if (!response.ok) throw new Error('请运行 npm start 更新本机扩展目录。');
      const ticket = await response.json();
      if (!config || config.port !== ticket.port || config.key === rejectedKey) {
        if (!ticket.code || !(Date.now() < ticket.until)) throw new Error('请运行 npm start 更新连接信息，再重新加载此扩展。');
        await enroll(ticket.port, ticket.code);
        ({ config } = await chrome.storage.local.get('config'));
      }
      if (closed || socket) return;
      hint = '正在连接本机服务；若服务已停止，使用 CLI 或 MCP 时会自动启动。';
      const peer = new WebSocket(endpoint(config.port));
      socket = peer;
      const opening = timers.setTimeout(() => {
        if (socket !== peer || peer.readyState !== WebSocket.CONNECTING) return;
        socket = null;
        peer.onclose = null;
        peer.close();
        retry();
      }, 5000);
      peer.onopen = () => {
        timers.clearTimeout(opening);
        if (socket === peer)
          peer.send(JSON.stringify({ type: 'hello', key: config.key, sessions: inventory, version }));
      };
      peer.onmessage = async event => {
        if (closed || socket !== peer) return;
        const msg = JSON.parse(event.data);
        if (msg.type === 'ready') {
          connected = true; rejectedKey = undefined;
          retryStep = 0;
          timers.clearTimeout(retryTimer);
          timers.clearInterval(ping);
          ping = timers.setInterval(() => emit({ type: 'ping' }), 18000);
        }
        if (msg.type !== 'command') return;
        try {
          const value = await tabs.execute(msg.session, msg.action, msg.args);
          if (peer.readyState === WebSocket.OPEN) sendResult(peer, msg.id, value);
        } catch (error) {
          if (peer.readyState === WebSocket.OPEN)
            peer.send(JSON.stringify({ type: 'result', id: msg.id, error: error.message, code: codeFor(error) }));
        }
      };
      peer.onclose = event => {
        timers.clearTimeout(opening);
        if (socket !== peer) return;
        connected = false;
        if (event.code === 1008) rejectedKey = config.key;
        timers.clearInterval(ping);
        socket = null;
        // Handing tabs back can wait on a stuck page; never let it delay reconnection.
        tabs.handoffAll().catch(() => {});
        retry();
      };
      peer.onerror = () => { if (socket === peer) peer.close(); };
    } catch (error) {
      hint = error.message;
      if (!socket) retry();
    } finally { connecting = false; }
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    const process = async () => {
      if (sender.id !== chrome.runtime.id) throw new Error('Unexpected sender');
      if (sender.url === chrome.runtime.getURL('options.html') && message.type === 'status') {
        await connect();
        return { connected, hint };
      }
      return tabs.switchControl(message, sender);
    };
    process().then(respond, error => respond({ error: error.message, code: codeFor(error) }));
    return true;
  });
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'connect') connect(); });
  chrome.alarms.create('connect', { periodInMinutes: 0.5 });
  connect();
  return {
    async close() {
      closed = true;
      connected = false;
      timers.clearTimeout(retryTimer);
      timers.clearInterval(ping);
      if (socket) { socket.onclose = null; socket.close(); }
      tabs.handoffAll().catch(() => {});
    }
  };
}
