import { codes, TabError } from './errors.js';

const bounded = (value, fallback, min, max) => Number.isInteger(value)
  ? Math.max(min, Math.min(value, max)) : fallback;
const maxStoredChars = 2_000_000;
const maxPending = 1000;
const decoder = new TextDecoder();

export function urlPatterns(match = []) {
  const values = typeof match === 'string' ? [match] : match;
  if (!Array.isArray(values) || values.length > 10 || values.some(value =>
    typeof value !== 'string' || !value || value.length > 2048))
    throw new TabError(codes.INVALID_REQUEST, 'Expected bounded URL regular expressions');
  try { return values.map(value => new RegExp(value)); }
  catch { throw new TabError(codes.INVALID_REQUEST, 'Invalid URL regular expression'); }
}
const matches = (patterns, url) => patterns.some(pattern => pattern.test(url));
const challengeBody = body => {
  if (!body || typeof body !== 'object') return false;
  // Inspect explicit response status/message fields, not arbitrary user-authored note text.
  return Number(body.code ?? body.status) === 461 ||
    /访问(?:过于)?频繁|请求(?:过于)?频繁|请完成安全验证|拖动滑块完成|verify you are human/i
      .test(String(body.message ?? body.msg ?? body.error ?? '').slice(0, 2000));
};

// Observation only: the only protocol operation this module can issue is getResponseBody for
// an already-finished request. No fetch/XHR injection, interception, replay, headers or cookies.
// Buffers are volatile and discarded on debugger detach; never resume/replay after a restart.
export class PassiveNetwork {
  #send;
  #onChallenge;
  #active = false;
  #patterns = [];
  #requests = new Map();
  #records = [];
  #sequence = 0;
  #generation = 0;
  #max = 100;
  #body = true;
  #maxBodyChars = 50000;
  #chars = 0;
  #dropped = 0;

  constructor(send, onChallenge = () => {}) {
    this.#send = send;
    this.#onChallenge = onChallenge;
  }
  get active() { return this.#active; }
  mark() { return this.#sequence; }
  start({ match, max, body = true, maxBodyChars } = {}) {
    const patterns = urlPatterns(match);
    if (!patterns.length) throw new TabError(codes.INVALID_REQUEST, 'network start requires match');
    this.#generation++;
    this.#patterns = patterns;
    this.#max = bounded(max, 100, 1, 500);
    this.#body = body !== false;
    this.#maxBodyChars = bounded(maxBodyChars, 50000, 1024, 200000);
    this.#requests.clear();
    this.#records = [];
    this.#chars = this.#dropped = 0;
    this.#active = true;
    return { active: true, cursor: this.mark(), max: this.#max, maxBodyChars: this.#maxBodyChars };
  }
  stop() {
    this.#active = false;
    this.#generation++;
    this.#requests.clear();
    for (const record of this.#records) {
      if (!record.ready) { record.ready = true; record.bodyError = 'Capture stopped before body was available'; }
    }
    return this.list({ includeBody: false });
  }
  list({ match, since = 0, limit = 500, includeBody = true, maxBodyChars } = {}) {
    const patterns = match === undefined ? null : urlPatterns(match);
    const selected = this.#records.filter(record => record.seq > since && (!patterns || matches(patterns, record.url)));
    const records = selected.slice(-bounded(limit, 500, 1, 500)).map(record => {
      const { _chars, body, ...metadata } = record;
      if (!includeBody || body === undefined) return metadata;
      if (maxBodyChars !== undefined && _chars > maxBodyChars) return { ...metadata, bodyTruncated: true };
      return { ...metadata, body };
    });
    return { active: this.#active, cursor: this.mark(), dropped: this.#dropped, records: structuredClone(records) };
  }
  ready(expect, since = 0) {
    const counts = expect.map(({ match, count = 1 }) => {
      const [pattern] = urlPatterns(match);
      const received = this.#records.filter(record =>
        record.seq > since && record.ready && !record.failed && pattern.test(record.url)).length;
      return { match, count, received };
    });
    return { ok: counts.every(item => item.received >= item.count), counts };
  }
  #trim() {
    while (this.#records.length > this.#max || this.#chars > maxStoredChars) {
      const removed = this.#records.shift();
      this.#chars -= removed._chars || 0;
      this.#dropped++;
    }
  }
  async event(method, params = {}) {
    if (method === 'Network.responseReceived' && Number(params.response?.status) === 461)
      this.#onChallenge({ type: 'HTTP_461', status: 461, at: Date.now(), url: String(params.response.url || '').slice(0, 4096) });
    if (!this.#active) return;
    if (method === 'Network.requestWillBeSent') {
      const seq = ++this.#sequence;
      const url = String(params.request?.url || '').slice(0, 4096);
      // A redirect reuses requestId; never let an earlier response satisfy a later wait.
      this.#requests.delete(params.requestId);
      // CORS preflights share the data URL but cannot satisfy a wait or fill a capture slot.
      // Response-level HTTP 461 detection still runs above, even for untracked preflights.
      if (params.request?.method === 'OPTIONS') return;
      if (matches(this.#patterns, url)) {
        this.#requests.set(params.requestId, {
          seq, requestId: params.requestId, url, method: String(params.request?.method || 'GET').slice(0, 16),
          startedAt: Date.now(), resourceType: String(params.type || '').slice(0, 40)
        });
        if (this.#requests.size > maxPending) this.#requests.delete(this.#requests.keys().next().value);
      }
      return;
    }
    const request = this.#requests.get(params.requestId);
    if (!request) return;
    if (method === 'Network.responseReceived') {
      const response = params.response || {};
      Object.assign(request, {
        status: Number(response.status), mimeType: String(response.mimeType || '').slice(0, 120),
        responseAt: Date.now(), ready: false
      });
      this.#records.push(request);
      this.#trim();
    } else if (method === 'Network.loadingFailed') {
      this.#requests.delete(params.requestId);
      Object.assign(request, { ready: true, failed: true, error: String(params.errorText || 'Network request failed').slice(0, 240) });
    } else if (method === 'Network.loadingFinished') {
      this.#requests.delete(params.requestId);
      request.finishedAt = Date.now();
      request.elapsedMs = request.finishedAt - request.startedAt;
      if (!this.#body) { request.ready = true; return; }
      const generation = this.#generation;
      try {
        const response = await this.#send('Network.getResponseBody', { requestId: params.requestId });
        if (!this.#active || generation !== this.#generation || !this.#records.includes(request)) return;
        let raw = String(response?.body || '');
        if (response?.base64Encoded) raw = decoder.decode(Uint8Array.from(atob(raw), character => character.charCodeAt(0)));
        request.bodyChars = raw.length;
        if (raw.length > this.#maxBodyChars) request.bodyTruncated = true;
        else {
          try {
            const body = JSON.parse(raw);
            if (challengeBody(body)) this.#onChallenge({ type: 'RATE_LIMIT', at: Date.now(), url: request.url });
            request.body = body;
            request._chars = raw.length;
            this.#chars += raw.length;
            this.#trim();
          } catch { request.bodyError = 'Response is not JSON'; }
        }
      } catch (error) {
        if (generation !== this.#generation) return;
        request.bodyError = String(error.message || 'Response body unavailable').slice(0, 240);
      } finally {
        if (generation === this.#generation) request.ready = true;
      }
    }
  }
}
