import { randomUUID } from 'node:crypto';
import { codes, fail, statusFor } from './errors.js';
import { protocolVersion } from './config.js';
import { redactDeep, redactText } from './redact.js';

// Bridges the workspace to the extension over Chrome's native messaging channel. `ws` is the
// connected port (null while the extension is offline); `info` and `error` describe its state.
export class NativeBridge {
  constructor(onEvent, { timeoutMs = 20000, send } = {}) {
    this.pending = new Map();
    this.ws = null;
    this.info = null;
    this.error = null;
    this.timeoutMs = timeoutMs;
    this.onEvent = onEvent;
    this.send = send || (() => {
      throw fail('Native channel unavailable', 503, codes.EXTENSION_OFFLINE);
    });
  }

  handle(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'hello') {
      if (this.ws) {
        this.error = { code: codes.EXTENSION_UNAUTHORIZED, message: 'Extension already connected' };
        return;
      }
      // Releases before negotiation was added used protocol 1 implicitly.
      const protocol = message.protocol ?? 1;
      if (protocol !== protocolVersion) {
        this.error = {
          code: codes.VERSION_MISMATCH, message: 'Extension and host protocols differ; update TabFerre',
          // `protocol` is the host's protocol; `received` is the peer's, or null when it was
          // missing or not an integer. Both ride on `status.extensionError` so a refused pair
          // is diagnosable. A hostile value is never echoed.
          protocol: protocolVersion, received: Number.isInteger(message.protocol) ? message.protocol : null
        };
        this.send({ type: 'incompatible', ...this.error });
        return;
      }
      this.ws = { native: true };
      this.info = { version: typeof message.version === 'string' ? message.version.slice(0, 40) : '', protocol };
      this.error = null;
      this.send({ type: 'ready', protocol: protocolVersion });
      this.onEvent({ type: 'inventory', sessions: message.sessions });
      return;
    }
    if (!this.ws) return;
    if (message.type === 'ping') return this.send({ type: 'pong' });
    if (message.type === 'event') return this.onEvent(message);
    if (message.type !== 'result') return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    if (message.error) {
      // Redact before the 300-character cut. Slicing first can end the message in the middle
      // of a credential (`Bearer AB`), and the host's later redaction has nothing left to
      // recognise. A cut that lands inside the placeholder is harmless: it carries no secret.
      const failure = fail(redactText(String(message.error)).slice(0, 300),
        statusFor(message.code), message.code || codes.ACTION_FAILED);
      // The extension only sends this when it knows. Missing stays missing, so a timeout or a
      // dropped channel is never mistaken for a provably undispatched action.
      if (typeof message.dispatched === 'boolean') failure.dispatched = message.dispatched;
      if (message.details !== undefined) failure.details = redactDeep(message.details);
      entry.reject(failure);
    } else {
      entry.resolve(message.value);
    }
  }

  call(session, action, args = {}, { signal = null, deadline = null } = {}) {
    if (!this.ws) throw fail('Extension offline; open Chrome and reload TabFerre', 503, codes.EXTENSION_OFFLINE);
    if (signal?.aborted) throw fail('Workflow cancelled before the browser call started', 409, codes.STOPPED);
    // A retry shares the action's original budget instead of getting a fresh full timeout:
    // two sequential 20s attempts would outlive both the host command budget and the caller.
    const budget = deadline === null ? this.timeoutMs
      : Math.max(1, Math.min(this.timeoutMs, deadline - Date.now()));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(fail('Native channel timed out; outcome unknown, inspect the tab before retrying', 504, codes.OUTCOME_UNKNOWN));
      }, budget);
      timer.unref?.();
      // A workflow cancel aborts the in-flight browser command instead of waiting out the
      // 20s command timeout. The command may already have reached the page, so the outcome is
      // reported as unknown and the workflow cleans up the tab.
      const onAbort = signal ? () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        reject(fail('Workflow cancelled while the browser call was in flight; outcome unknown', 504, codes.OUTCOME_UNKNOWN));
      } : null;
      if (onAbort) signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, signal, onAbort });
      try { this.send({ type: 'command', id, session, action, args }); }
      catch (error) {
        // A failed write proves the extension never received the command, so this one is
        // safe to retry; a later timeout or disconnect proves nothing and stays unknown.
        this.pending.delete(id);
        cleanup();
        reject(Object.assign(fail(`Native channel send failed: ${error.message}`, 503, codes.EXTENSION_OFFLINE),
          { dispatched: false }));
      }
    });
  }

  disconnect() {
    if (!this.ws) return;
    this.ws = null;
    this.info = null;
    this.error ||= { code: codes.EXTENSION_OFFLINE, message: 'Extension disconnected' };
    for (const { reject, timer, signal, onAbort } of this.pending.values()) {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      reject(fail('Extension disconnected; outcome unknown, inspect the page before retrying', 503, codes.OUTCOME_UNKNOWN));
    }
    this.pending.clear();
  }

  close() {
    this.disconnect();
  }
}
