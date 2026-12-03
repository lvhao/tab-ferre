// The single redaction primitive set for everything the host can return, log or persist:
// batch result URLs and errors, workflow digest snippets, run artifacts and archive/host log
// messages. Surfaces call these helpers instead of keeping their own key lists, so a new
// credential form only has to be taught here once.
//
// Key-based matching is the primary rule; value-based rules (URLs, Bearer tokens, key=value,
// JSON) catch credentials that appear without a usable key. Protocol fields (`code`,
// `hasSecret`, `ok`, `partial`) are never decided here: adapters keep those and only send the
// opaque `message`/`details` through this module.

export const REDACTED = 'redacted';

// A depth cap keeps a hostile or accidental deep structure from overflowing the stack; the
// capped value fails closed instead of returning the original subtree.
export const redactMaxDepth = 12;

// Segment names that carry credential meaning anywhere in a key. `sign` and `auth` are exact
// segments, so `design`/`author` survive. `token`/`tokens` are deliberately absent: they are
// complete keys, suffixes, or a `token` + value-ish pair, which keeps `tokenCount` safe.
const strongSegments = new Set([
  'auth', 'authorization', 'authtoken', 'sessionid', 'sessiontoken',
  'phpsessid', 'jsessionid', 'csrf', 'xsrf', 'apikey', 'accesskey', 'secret', 'clientsecret',
  'privatekey', 'password', 'passwd', 'pwd', 'passcode', 'credential', 'credentials', 'otp',
  'totp', 'cvv', 'cvc', 'jwt', 'bearer', 'cookie', 'nonce', 'signature', 'sign'
]);

// Complete keys that are credentials even though their words are generic. `code`/`state`
// only match as a whole key, so `statusCode`, `country_code`, `coupon_code`, `zip_code` and
// `status` keep their values. `connect.sid` normalises to `connect_sid`.
const exactKeys = new Set([
  ...strongSegments,
  'token', 'tokens', 'code', 'state', 'session', 'session_id', 'sid', 'sig', 'key', 'sso',
  'ticket', 'ticket_id', 'api_key', 'access_key', 'access_key_id', 'accesskeyid',
  'aws_access_key_id', 'awsaccesskeyid', 'accesskey', 'private_key', 'session_key',
  'encryption_key', 'signing_key', 'master_key', 'verification_code', 'mfa_code',
  'security_code', 'oauth_state', 'token_value', 'token_string', 'token_hash',
  'token_secret', 'token_key', 'connect_sid'
]);

// Suffixes are matched against the joined segments (`my_token` -> `mytoken`), which covers
// prefixed and camelCase names without making `key`/`code`/`state`/`session` suffixes.
const sensitiveSuffixes = [
  'token', 'tokens', 'secret', 'passwd', 'pwd', 'passcode', 'sessionid', 'signature',
  'credential', 'apikey', 'accesskey', 'privatekey', 'oauth'
];

// Metadata keys describe a credential instead of carrying one. They are checked before the
// strong/exact/suffix rules so `hasSecret: true` and `tokenCount: 3` keep their values.
const metadataKeys = new Set([
  'has_secret', 'hassecret', 'has_token', 'hastoken', 'contains_secret', 'containssecret',
  'contains_token', 'containstoken', 'secret_count', 'secretcount', 'token_count',
  'tokencount', 'token_type', 'tokentype', 'secret_detected', 'secretdetected'
]);
const metadataPrefixes = ['has_', 'contains_'];
const metadataSuffixes = [
  '_count', '_type', '_status', '_enabled', '_present', '_detected', '_required', '_length',
  '_expiry', '_expires', '_expires_at', '_ttl', '_age', '_size'
];

const tokenValueFollowers = new Set(['value', 'string', 'hash', 'secret', 'key']);

// camelCase/PascalCase boundaries become separators before splitting on non-alphanumerics, so
// `accessToken`, `XSRF-TOKEN` and `access%5Ftoken` (decoded by URLSearchParams) agree.
function keyParts(key) {
  const normalised = String(key ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  const segments = normalised.split(/[^a-z0-9]+/).filter(Boolean);
  return { segments, snake: segments.join('_'), joined: segments.join('') };
}

function isMetadataKey(snake, joined) {
  if (metadataKeys.has(snake) || metadataKeys.has(joined)) return true;
  // A complete credential key (token_value, access_key_id) is never metadata, even if a
  // suffix rule would otherwise look at it.
  if (exactKeys.has(snake) || exactKeys.has(joined)) return false;
  if (metadataPrefixes.some(prefix => snake.startsWith(prefix))) return true;
  return metadataSuffixes.some(suffix => snake.endsWith(suffix));
}

export function sensitiveKey(key) {
  const { segments, snake, joined } = keyParts(key);
  if (!segments.length) return false;
  if (isMetadataKey(snake, joined)) return false;
  if (segments.some(segment => strongSegments.has(segment))) return true;
  if (exactKeys.has(snake) || exactKeys.has(joined)) return true;
  if (sensitiveSuffixes.some(suffix => joined.endsWith(suffix))) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if ((segments[i] === 'token' || segments[i] === 'tokens') &&
      tokenValueFollowers.has(segments[i + 1])) return true;
  }
  return false;
}

function redactParams(params) {
  let changed = false;
  const next = new URLSearchParams();
  for (const [key, value] of params) {
    if (sensitiveKey(key)) {
      next.append(key, REDACTED);
      changed = true;
    } else next.append(key, value);
  }
  return { changed, query: next.toString() };
}

// OAuth implicit flows and some signed links put credentials in the fragment. A hash with a
// query (`#/route?code=...`) keeps its route; a hash that starts with key=value pairs is
// treated as parameters. Plain anchors and `#/route/access_token=...` are left alone.
function redactHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) return hash;
  const split = raw.indexOf('?');
  let route = '';
  let source = raw;
  if (split >= 0) {
    route = raw.slice(0, split);
    source = raw.slice(split + 1);
  } else if (!/^[^/?#]+=/.test(raw)) return hash;
  const { changed, query } = redactParams(new URLSearchParams(source));
  if (!changed) return hash;
  return `#${route}${route ? '?' : ''}${query}`;
}

export function redactUrl(value) {
  if (typeof value !== 'string' || !value) return value;
  let url;
  try { url = new URL(value); } catch { return value; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return value;
  let changed = false;
  if (url.username || url.password) {
    url.username = '';
    url.password = '';
    changed = true;
  }
  const { changed: queryChanged, query } = redactParams(url.searchParams);
  if (queryChanged) {
    url.search = query;
    changed = true;
  }
  const hash = redactHash(url.hash);
  if (hash !== url.hash) {
    url.hash = hash;
    changed = true;
  }
  return changed ? url.href : value;
}

const PARSE_FAILED = Symbol('parse-failed');

function tryParseJson(text) {
  try { return JSON.parse(text); } catch { return PARSE_FAILED; }
}

// Redact every balanced JSON object/array embedded in prose. Only outermost groups are
// parsed: an inner group is part of its parent's parse, and parsing at every closing bracket
// would make a deeply nested block quadratic. A group that is not valid JSON is left for the
// key-based passes that follow.
function redactJsonBlocks(text) {
  if (!text.includes('{') && !text.includes('[')) return text;
  const frames = [];
  const groups = [];
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{' || char === '[') {
      frames.push({ start: i, close: char === '{' ? '}' : ']' });
      continue;
    }
    if ((char === '}' || char === ']') && frames.length &&
      frames[frames.length - 1].close === char) {
      const frame = frames.pop();
      if (!frames.length) groups.push({ start: frame.start, end: i });
    }
  }
  if (!groups.length) return text;
  const parts = [];
  let last = 0;
  for (const group of groups) {
    parts.push(text.slice(last, group.start));
    const parsed = tryParseJson(text.slice(group.start, group.end + 1));
    parts.push(parsed === PARSE_FAILED
      ? text.slice(group.start, group.end + 1)
      : JSON.stringify(redactDeep(parsed)));
    last = group.end + 1;
  }
  parts.push(text.slice(last));
  return parts.join('');
}

// One linear pass that records, for each opener, the index of its matching closer. A lookup
// per sensitive key is then O(1); scanning from each key instead would be quadratic when many
// keys open unclosed blocks.
function buildBracketMap(text) {
  const matches = new Map();
  const stack = [];
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{' || char === '[') {
      stack.push({ start: i, close: char === '{' ? '}' : ']' });
      continue;
    }
    if ((char === '}' || char === ']') && stack.length &&
      stack[stack.length - 1].close === char) {
      matches.set(stack.pop().start, i);
    }
  }
  return matches;
}

// Fallback for a sensitive key whose value is a brace/bracket block that is not valid JSON
// (for example a template literal). The whole block is replaced, so no nested secret survives.
// An unclosed block is replaced through the end of the text: fail closed rather than guess.
function redactKeyedBlocks(text) {
  const pattern = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)(?=[{[])/g;
  let matches;
  let out = '';
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (!sensitiveKey(match[2])) continue;
    matches ||= buildBracketMap(text);
    const start = match.index + match[0].length;
    const end = matches.get(start) ?? text.length - 1;
    out += text.slice(last, match.index) +
      `${match[1]}${match[2]}${match[1]}${match[3]}${REDACTED}`;
    last = end + 1;
    pattern.lastIndex = end + 1;
  }
  return last ? out + text.slice(last) : text;
}

// A key may be bare, single-quoted or double-quoted; the value may be quoted with either
// quote and may contain escapes. Keys allow dots so `details.token=...` is recognised.
const keyValueDouble = /(?<![A-Za-z0-9_$.-])([A-Za-z_$][A-Za-z0-9_$.-]{0,255})(\s*=\s*)(")((?:\\[\s\S]|[^"\\])*)"/g;
const keyValueSingle = /(?<![A-Za-z0-9_$.-])([A-Za-z_$][A-Za-z0-9_$.-]{0,255})(\s*=\s*)(')((?:\\[\s\S]|[^'\\])*)'/g;
const keyValueBare = /(?<![A-Za-z0-9_$.-])([A-Za-z_$][A-Za-z0-9_$.-]{0,255})(\s*=\s*)([^&\s"'<>{}#]+)/g;

const redactKeyValue = (match, key, separator, quote) =>
  sensitiveKey(key) ? `${key}${separator}${quote}${REDACTED}${quote}` : match;
const redactKeyValueBare = (match, key, separator) =>
  sensitiveKey(key) ? `${key}${separator}${REDACTED}` : match;

const keyColonDouble = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)(")((?:\\[\s\S]|[^"\\])*)"/g;
const keyColonSingle = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)(')((?:\\[\s\S]|[^'\\])*)'/g;
const keyColonBare = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)([^\s"',<>&{}]+)/g;

// These regexes must stay linear on hostile input. Three properties keep them so: identifier
// runs are bounded, the lookbehind makes a key start only at a non-identifier boundary (so a
// long run of letters is not retried from every offset), and bare values exclude quotes and
// braces. Do not add a pattern that re-scans an unbounded run.
const redactKeyColon = (match, keyQuote, key, separator, valueQuote) =>
  sensitiveKey(key)
    ? `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`
    : match;
const redactKeyColonBare = (match, keyQuote, key, separator) =>
  sensitiveKey(key) ? `${keyQuote}${key}${keyQuote}${separator}${REDACTED}` : match;

function redactString(text) {
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    const parsed = tryParseJson(trimmed);
    if (parsed !== PARSE_FAILED) return JSON.stringify(redactDeep(parsed));
  }
  // Absolute URLs first: query/fragment credentials are handled with URL semantics.
  let out = text.replace(/https?:\/\/[^\s"'<>]+/gi, match => redactUrl(match));
  // Header names keep their separator; the value stops at a comma/semicolon or line end so
  // later fields on the same line survive.
  out = out
    .replace(/\b((?:proxy-)?authorization)(\s*[:=]\s*)(?!["'])[^\r\n,;]+/gi,
      (match, name, separator) => `${name}${separator}${REDACTED}`)
    .replace(/\b((?:set-)?cookie)(\s*[:=]\s*)[^\r\n]+/gi,
      (match, name, separator) => `${name}${separator}${REDACTED}`)
    // Bare Bearer credentials: the scheme stays, the token does not.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, `Bearer ${REDACTED}`);
  // JSON embedded in prose, then the non-JSON sensitive-key fallback.
  out = redactKeyedBlocks(redactJsonBlocks(out));
  return out
    .replace(keyValueDouble, redactKeyValue)
    .replace(keyValueSingle, redactKeyValue)
    .replace(keyValueBare, redactKeyValueBare)
    .replace(keyColonDouble, redactKeyColon)
    .replace(keyColonSingle, redactKeyColon)
    .replace(keyColonBare, redactKeyColonBare);
}

export function redactText(value) {
  let text;
  try { text = typeof value === 'string' ? value : String(value ?? ''); }
  catch { return REDACTED; }
  try { return redactString(text); }
  catch { return REDACTED; }
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value, enumerable: true, writable: true, configurable: true
  });
}

function walk(value, depth, seen) {
  if (depth > redactMaxDepth) return REDACTED;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    if (seen.has(value)) return REDACTED;
    seen.add(value);
    const copy = value.map(item => walk(item, depth + 1, seen));
    seen.delete(value);
    return copy;
  }
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Error) return redactError(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof Map !== 'undefined' && (value instanceof Map || value instanceof Set)) return REDACTED;
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return REDACTED;
  if (seen.has(value)) return REDACTED;
  seen.add(value);
  const copy = {};
  for (const key of Object.keys(value)) {
    if (key === 'rawHrefs' || key === '_raws') continue;
    if (sensitiveKey(key)) {
      const item = value[key];
      // Nothing to hide in a missing value; everything else, including an object or array,
      // becomes the placeholder so a nested secret cannot survive.
      setOwn(copy, key, item === null || item === undefined ? item : REDACTED);
      continue;
    }
    setOwn(copy, key, walk(value[key], depth + 1, seen));
  }
  seen.delete(value);
  return copy;
}

export function redactDeep(value) {
  try { return walk(value, 0, new WeakSet()); }
  catch { return REDACTED; }
}

// The error surface shared by batch results, digests and host replies. `code` and `hasSecret`
// keep the producer's meaning; only `message` and the opaque `details` are redacted.
export function redactError(error, fallbackCode = 'ACTION_FAILED') {
  const source = error && typeof error === 'object' ? error : undefined;
  const message = source ? source.message : error;
  const result = {
    error: redactText(message ?? '').slice(0, 500),
    code: (source && source.code) || fallbackCode
  };
  if (source && source.hasSecret !== undefined) result.hasSecret = Boolean(source.hasSecret);
  if (source && source.details !== undefined) result.details = redactDeep(source.details);
  return result;
}
