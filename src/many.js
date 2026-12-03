// Host-side multi-session primitives: read_many, close_many and open_many. They only schedule
// the existing single-session actions on the host, so the extension sees the same read/close/
// open calls it always has. Every batch is hard-capped at ten sessions or tabs regardless of
// the environment-tunable round quota, and workflow callers can only lower these caps.

export const manyMaxSessions = 10;
export const manyMaxTabs = 10;
export const manyMaxConcurrency = 10;
export const manyMaxChars = 100000;
export const manyDefaultChars = 2000;
export const manyMaxTotalChars = 100000;
export const manyDefaultPauseMs = 1200;
export const manyLoadingRetryMs = 250;
export const manyLoadingRetries = 12;

const sessionId = { type: 'string', minLength: 36, maxLength: 36 };
const optional = spec => ({ ...spec, optional: true });
const between = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

export const readManyProperties = {
  sessions: { type: 'array', minItems: 1, maxItems: manyMaxSessions, items: sessionId },
  concurrency: optional(between(1, manyMaxConcurrency)),
  maxChars: optional(between(1, manyMaxChars)),
  includeText: optional({ type: 'boolean' }),
  failFast: optional({ type: 'boolean' })
};

export const closeManyProperties = {
  sessions: { type: 'array', minItems: 1, maxItems: manyMaxSessions, items: sessionId },
  concurrency: optional(between(1, manyMaxConcurrency)),
  keepHuman: optional({ type: 'boolean' })
};

export const openManyProperties = {
  urls: {
    type: 'array', minItems: 1, maxItems: manyMaxTabs,
    items: { type: 'string', minLength: 1, maxLength: 2048 }
  },
  name: optional({ type: 'string', maxLength: 24 }),
  newRound: optional({ type: 'boolean' }),
  referrer: optional({ type: 'string', maxLength: 2048 }),
  keepLive: optional({ type: 'boolean' }),
  concurrency: optional(between(1, manyMaxConcurrency)),
  ramp: optional({
    type: 'array', minItems: 1, maxItems: manyMaxTabs, items: between(1, manyMaxTabs)
  }),
  batchPauseMs: optional(between(0, 10000)),
  cleanup: optional({ type: 'string', enum: ['close_opened', 'keep_opened'] })
};

// Query parameters that authenticate a request: xsec_token, accessToken, sessionid, ...
// Returned URLs keep their shape but never a credential; the caller keeps the original if it
// needs to reopen the page.
const sensitiveSegments = new Set([
  'token', 'auth', 'authorization', 'secret', 'password', 'passwd', 'session', 'sessionid',
  'sid', 'sig', 'signature', 'credential', 'credentials', 'apikey', 'accesskey', 'key',
  'ticket', 'nonce'
]);
const isSensitiveKey = key => key
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
  .toLowerCase()
  .split(/[^a-z0-9]+/)
  .some(segment => sensitiveSegments.has(segment));

export function redactUrl(value) {
  if (typeof value !== 'string' || !value) return value;
  let url;
  try { url = new URL(value); } catch { return value; }
  if (!['http:', 'https:'].includes(url.protocol)) return value;
  let changed = false;
  for (const key of [...url.searchParams.keys()]) {
    if (!isSensitiveKey(key)) continue;
    url.searchParams.set(key, 'redacted');
    changed = true;
  }
  if (url.username || url.password) {
    url.username = '';
    url.password = '';
    changed = true;
  }
  return changed ? url.href : value;
}

// A referrer is advisory: anything that is not a plain same-origin http(s) URL is dropped
// instead of failing the batch. High-risk hosts refuse to open without one later on.
export function sameOriginReferrer(value, origin) {
  if (value === undefined) return undefined;
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
  return url.origin === origin ? url.href : undefined;
}

// First waves use the caller's ramp sizes, everything after uses concurrency. Sizes above the
// concurrency cap are clamped so `ramp` can never open more tabs at once than requested.
export function rampWaves(ramp, concurrency, total) {
  const waves = [];
  let remaining = total, index = 0;
  while (remaining > 0) {
    const requested = ramp?.[index] ?? concurrency;
    const size = Math.max(1, Math.min(requested, concurrency, remaining));
    waves.push(size);
    remaining -= size;
    index++;
  }
  return waves;
}

// Run worker over items with at most `concurrency` in flight and keep the input order.
export async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, lane));
  return results;
}
