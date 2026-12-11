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

// Singular forms let a plural key keep its meaning (`secrets`, `cookies`) and let metadata
// flags stay metadata (`hasSecrets`, `tokenCounts`). Only one trailing `s`/`es` is removed.
const singularCandidates = form => {
  const out = [form];
  if (form.endsWith('es')) out.push(form.slice(0, -2));
  if (form.endsWith('s')) out.push(form.slice(0, -1));
  return out;
};

// camelCase/PascalCase boundaries become separators before splitting on non-alphanumerics, so
// `accessToken`, `XSRF-TOKEN` and `access%5Ftoken` (decoded by URLSearchParams) agree.
// Array indices (`access_token[0]`, `token[0][1]`) and trailing numeric segments
// (`token_0`, `code_0`) are dropped first: qs/PHP-style forms carry the same credential under
// an indexed name, and keeping the index would hide it from the suffix rule.
function keyParts(key) {
  const normalised = String(key ?? '')
    .replace(/\[\d*\]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  const segments = normalised.split(/[^a-z0-9]+/).filter(Boolean);
  while (segments.length > 1 && /^\d+$/.test(segments[segments.length - 1])) segments.pop();
  const snake = segments.join('_');
  const joined = segments.join('');
  return { segments, snake, joined };
}

function isMetadataKey(snake, joined) {
  if (metadataKeys.has(snake) || metadataKeys.has(joined)) return true;
  // A complete credential key (token_value, access_key_id) is never metadata, even if a
  // suffix rule would otherwise look at it.
  if (exactKeys.has(snake) || exactKeys.has(joined)) return false;
  for (const form of singularCandidates(snake)) {
    if (metadataKeys.has(form)) return true;
    // A singular credential key (token, secret) is not a metadata suffix match.
    if (exactKeys.has(form)) continue;
    if (metadataPrefixes.some(prefix => form.startsWith(prefix))) return true;
    if (metadataSuffixes.some(suffix => form.endsWith(suffix))) return true;
  }
  return false;
}

// Plural fallback applies to strong segments (any position) and to composite exact keys. A
// generic word that is a credential only as a complete key (`session`, `key`, `code`, `state`,
// `ticket`, `sig`, `sso`) never takes the plural: `sessions`/`keys`/`codes` are protocol field
// names (`open_many.sessions`, `steps[].result.sessions`, the `keys` schema), and turning them
// into `redacted` would destroy structure that AC-19 requires to survive. `sid` is deliberately
// absent from this list: `sids`/`connect_sids` are credential keys, so their plural still hits.
const nonPluralGenericKeys = new Set([
  'session', 'key', 'code', 'state', 'ticket', 'sig', 'sso'
]);

// Read-only view of the key lists above. The extension keeps a parallel copy (it is a
// separate bundle and may not import this module), so the parity test compares these arrays
// against the extension's; a new key added on one side alone then fails that test. Sorted
// arrays rather than the live Sets, so no caller can mutate the rules at runtime.
const sorted = values => Object.freeze([...values].sort());
export const redactionKeys = Object.freeze({
  strongSegments: sorted(strongSegments),
  exactKeys: sorted(exactKeys),
  sensitiveSuffixes: sorted(sensitiveSuffixes),
  metadataKeys: sorted(metadataKeys),
  metadataPrefixes: sorted(metadataPrefixes),
  metadataSuffixes: sorted(metadataSuffixes),
  tokenValueFollowers: sorted(tokenValueFollowers),
  nonPluralGenericKeys: sorted(nonPluralGenericKeys)
});

function isStrongSegment(segment) {
  if (strongSegments.has(segment)) return true;
  return segment.length > 1 && segment.endsWith('s') &&
    strongSegments.has(segment.slice(0, -1));
}

// True only for a key that is exactly one of the generic words (or its plural), such as
// `sessions` or `codes`. A composite key (`session_keys`, `ticket_ids`) is not this.
function isNonPluralGeneric(segments) {
  return segments.length === 1 &&
    singularCandidates(segments[0]).some(form => nonPluralGenericKeys.has(form));
}

const hasSensitiveSuffix = form => sensitiveSuffixes.some(suffix => form.endsWith(suffix));

export function sensitiveKey(key) {
  const { segments, snake, joined } = keyParts(key);
  if (!segments.length) return false;
  if (isMetadataKey(snake, joined)) return false;
  if (segments.some(isStrongSegment)) return true;
  if (exactKeys.has(snake) || exactKeys.has(joined)) return true;
  // Composite credential keys keep their meaning in the plural (`verification_codes`,
  // `session_keys`, `ticket_ids`, `oauth_states`, `token_values`): drop one trailing s/es
  // from the whole key and look the singular up in the exact list. The generic words above
  // are excluded so the protocol plurals stay intact, while `sids`/`connect_sids` are hit.
  if (!isNonPluralGeneric(segments) &&
    (singularCandidates(snake).some(form => exactKeys.has(form)) ||
      singularCandidates(joined).some(form => exactKeys.has(form)))) return true;
  if (hasSensitiveSuffix(joined)) return true;
  // Suffix rules also accept a plural: `apiKeys`, `accessTokens`, `privateKeys`. This stays a
  // suffix rule, so it cannot revive the complete-key-only words above.
  if (singularCandidates(joined).some(hasSensitiveSuffix)) return true;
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
// would make a deeply nested block quadratic. A group that is not valid JSON is masked and
// returned in `blocks` so the value-based passes can still process it.
function redactJsonBlocks(text, mask) {
  if (!text.includes('{') && !text.includes('[')) return { text, blocks: [] };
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
  if (!groups.length) return { text, blocks: [] };
  // Every block is replaced by an opaque sentinel and put aside, so the value-based passes
  // only ever see prose. A valid block is redacted as data; an invalid one is kept verbatim
  // and given the value-based passes on its own. Scanning the whole string instead is what
  // let a `Cookie:` rule inside a JSON string eat the closing quote and break the JSON.
  const parts = [];
  const blocks = [];
  let last = 0;
  for (const group of groups) {
    parts.push(text.slice(last, group.start));
    const raw = text.slice(group.start, group.end + 1);
    const parsed = tryParseJson(raw);
    parts.push(mask(blocks.length));
    // A valid block is already redacted as data and must not be scanned again: a header rule
    // over its JSON text would eat the closing quote. An invalid block gets the value-based
    // passes on its own text instead.
    blocks.push(parsed === PARSE_FAILED
      ? { text: raw, valid: false }
      : { text: JSON.stringify(redactDeep(parsed)), valid: true });
    last = group.end + 1;
  }
  parts.push(text.slice(last));
  return { text: parts.join(''), blocks };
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
  const pattern = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*[:=]\s*)(?=[{[])/g;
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
// Value start/stop rule (single source of truth; keep both regexes in sync with this comment):
// a value's FIRST character decides whether it is a keyed block — only `[` and `{` are block
// openers. Any other first character starts an ordinary value, and from then on the terminator
// set is fixed: `&`, whitespace, quotes, `<`, `>`, `#`. Inside an ordinary value `[` `]` `{` `}`
// are all plain characters. Do not add a closing bracket to the first-character class: excluding
// `]`/`}` is what dropped `token=]S3CR3T` entirely (QA r3 B5 -> r4 B8).
const keyValueBare = /(?<![A-Za-z0-9_$.-])([A-Za-z_$][A-Za-z0-9_$.-]{0,255})(\s*=\s*)([^&\s"'<>[#{][^&\s"'<>#]*)/g;

const redactKeyValue = (match, key, separator, quote) =>
  sensitiveKey(key) ? `${key}${separator}${quote}${REDACTED}${quote}` : match;
const redactKeyValueBare = (match, key, separator) =>
  sensitiveKey(key) ? `${key}${separator}${REDACTED}` : match;

const keyColonDouble = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)(")((?:\\[\s\S]|[^"\\])*)"/g;
const keyColonSingle = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)(')((?:\\[\s\S]|[^'\\])*)'/g;
// Same start/stop rule as keyValueBare: only `[`/`{` as the first character enter the keyed
// block path; a value that starts with `]`/`}` (or anything else) is an ordinary value that
// runs to the fixed terminator set.
const keyColonBare = /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,255})\1(\s*:\s*)([^\s"',<>&[{])([^\s"',<>&]*)/g;

// These regexes must stay linear on hostile input. Three properties keep them so: identifier
// runs are bounded, the lookbehind makes a key start only at a non-identifier boundary (so a
// long run of letters is not retried from every offset), and bare values exclude quotes and
// object/array openers. Do not add a pattern that re-scans an unbounded run.
const redactKeyColon = (match, keyQuote, key, separator, valueQuote) =>
  sensitiveKey(key)
    ? `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`
    : match;
const redactKeyColonBare = (match, keyQuote, key, separator) =>
  sensitiveKey(key) ? `${keyQuote}${key}${keyQuote}${separator}${REDACTED}` : match;

// Value-based passes for text that is not inside a valid JSON block. Order matters: URLs
// first, then headers, then bare Bearer, then the key/value and key: value rules.
function redactProse(text) {
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, match => redactUrl(match))
    // Header names keep their separator; the value stops at a comma/semicolon or line end so
    // later fields on the same line survive. The whole value goes, quoted or not. A trailing
    // quote with no partner inside the value belongs to an enclosing string literal (prose
    // such as `note: "Authorization: Bearer X"`), so it is put back; valid JSON never reaches
    // this pass because it is masked first.
    .replace(/\b((?:proxy-)?authorization)(\s*[:=]\s*)([^\r\n,;]*)/gi,
      (match, name, separator, rawValue) => {
        let value = rawValue;
        let tail = '';
        const quote = value.slice(-1);
        if ((quote === '"' || quote === "'") &&
          (value.split(quote).length - 1) % 2 === 1) {
          tail = quote;
          value = value.slice(0, -1);
        }
        if (!value.trim()) return match;
        return `${name}${separator}${REDACTED}${tail}`;
      })
    .replace(/\b((?:set-)?cookie)(\s*[:=]\s*)[^\r\n]+/gi,
      (match, name, separator) => `${name}${separator}${REDACTED}`)
    // Bare Bearer credentials: the scheme stays, the token does not.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, `Bearer ${REDACTED}`)
    .replace(keyValueDouble, redactKeyValue)
    .replace(keyValueSingle, redactKeyValue)
    .replace(keyValueBare, redactKeyValueBare)
    .replace(keyColonDouble, redactKeyColon)
    .replace(keyColonSingle, redactKeyColon)
    .replace(keyColonBare, redactKeyColonBare);
}

// A sentinel that cannot collide with the input, with a length independent of the input.
// A fixed NUL+digit scheme can be typed or smuggled into a page body, and a collision would
// splice a raw block back into the output. The earlier fix lengthened a NUL prefix until it was
// absent, which made the sentinel grow with the longest NUL run in the input; with many blocks
// that length multiplied by the block count (10 K NUL + 8000 blocks took ~1.2 s). Instead we
// pick a single delimiter character that does not occur in the input at all, so a sentinel
// `delim + counter + delim` can never match input text and its length is fixed (one char each
// side). One linear pass records which code units are present; the first absent, sentinel-safe
// code unit is the delimiter. Whitespace and the value terminators are never chosen, so a
// sentinel is always consumed by the bare-value rule when it stands in for a sensitive key's
// value (keeping B2 working).
const SENTINEL_AVOID = new Set([...'&"\'<>#[]{},:='].map(char => char.charCodeAt(0)));

function isSentinelSafe(code) {
  if (code >= 0xd800 && code <= 0xdfff) return false; // lone surrogate halves
  const char = String.fromCharCode(code);
  if (/\s/.test(char)) return false;
  // Letters and digits could be read as a key or a value by the prose rules; a sentinel must
  // never look like one, so only control/symbol code units are eligible.
  if (/[A-Za-z0-9]/.test(char)) return false;
  return !SENTINEL_AVOID.has(code);
}

function makeSentinel(text) {
  const present = new Set();
  for (let i = 0; i < text.length; i += 1) present.add(text.charCodeAt(i));
  let code = -1;
  // Prefer a low control character; fall back to any absent BMP code unit.
  for (let candidate = 0; candidate <= 0xffff; candidate += 1) {
    if (!isSentinelSafe(candidate) || present.has(candidate)) continue;
    code = candidate;
    break;
  }
  if (code < 0) return null; // every sentinel-safe code unit occurs: cannot mask safely
  const delim = String.fromCharCode(code);
  const escaped = delim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let counter = 0;
  return {
    delim,
    escaped,
    next: () => `${delim}${counter++}${delim}`
  };
}

// Restore masked blocks. A sentinel the prose passes consumed belonged to a sensitive key
// (`token=[…]`) and stays dropped; a surviving one becomes its block, which is re-processed
// only when it was not valid JSON. The delimiter does not occur in the input, so the only
// matches are our sentinels; one pass keeps this linear even with thousands of small blocks.
function restoreBlocks(text, blocks, escapedDelim) {
  const pattern = new RegExp(`${escapedDelim}(\\d+)${escapedDelim}`, 'g');
  return text.replace(pattern, (match, index) => {
    const block = blocks[Number(index)];
    if (!block) return match;
    return block.valid ? block.text : redactKeyedBlocks(redactProse(block.text));
  });
}

function redactString(text) {
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    const parsed = tryParseJson(trimmed);
    if (parsed !== PARSE_FAILED) return JSON.stringify(redactDeep(parsed));
  }
  const sentinel = makeSentinel(text);
  if (!sentinel) return redactKeyedBlocks(redactProse(text));
  const { text: scanned, blocks } = redactJsonBlocks(text, sentinel.next);
  if (!blocks.length) return redactKeyedBlocks(redactProse(scanned));
  return restoreBlocks(redactKeyedBlocks(redactProse(scanned)), blocks, sentinel.escaped);
}

export function redactText(value) {
  let text;
  try { text = typeof value === 'string' ? value : String(value ?? ''); }
  catch { return REDACTED; }
  try { return redactString(text); }
  catch { return REDACTED; }
}

// The secret_fill context carries one plaintext value in a command payload. General redaction
// leaves `value=` alone (it is a common, harmless assignment), so the fill path scrubs those
// assignments explicitly before the text can reach an error message, a log or a result.
const secretFillAssignment = /\b(value|password|secret)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
export function redactSecretFill(value) {
  let text;
  try { text = typeof value === 'string' ? value : String(value ?? ''); }
  catch { return REDACTED; }
  return redactText(text).replace(secretFillAssignment, (match, key) => `${key}=${REDACTED}`);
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
  // A function (including toJSON) would be executed by JSON.stringify; never carry it.
  if (typeof value === 'function') return REDACTED;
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

// Reading a property on an untrusted object can throw (a hostile getter). Every read that can
// reach caller-supplied data goes through this so `redactError` stays total. A throw is
// distinguishable from an absent property: the former fails closed to the placeholder.
const READ_THREW = Symbol('read-threw');
function safeGet(object, key) {
  try { return object[key]; } catch { return READ_THREW; }
}

// The error surface shared by batch results, digests and host replies. `code` and `hasSecret`
// keep the producer's meaning; only `message` and the opaque `details` are redacted.
// Idempotent: an already-redacted envelope has no `message`, so its `error` text is used and
// re-redacting leaves it unchanged instead of blanking it.
export function redactError(error, fallbackCode = 'ACTION_FAILED') {
  const source = error && typeof error === 'object' ? error : undefined;
  if (!source) {
    return { error: redactText(error ?? '').slice(0, 500), code: fallbackCode };
  }
  try {
    // Read the protocol fields first so a hostile message/details getter cannot cost them.
    const code = safeGet(source, 'code');
    const result = { error: '', code: (code === READ_THREW ? undefined : code) || fallbackCode };
    let message = safeGet(source, 'message');
    if (message === undefined) message = safeGet(source, 'error');
    result.error = message === READ_THREW
      ? REDACTED
      : redactText(message ?? '').slice(0, 500);
    const hasSecret = safeGet(source, 'hasSecret');
    if (hasSecret !== undefined && hasSecret !== READ_THREW)
      result.hasSecret = Boolean(hasSecret);
    const details = safeGet(source, 'details');
    if (details !== undefined && details !== READ_THREW) result.details = redactDeep(details);
    // Retry protocol fields are booleans/numbers, not text: pass them through unchanged so
    // batch halts and digests keep the same retry story as a single action.
    const dispatched = safeGet(source, 'dispatched');
    if (typeof dispatched === 'boolean') result.dispatched = dispatched;
    const attempt = safeGet(source, 'attempt');
    if (Number.isInteger(attempt) && attempt > 0) result.attempt = attempt;
    const retried = safeGet(source, 'retried');
    if (retried === true) result.retried = true;
    return result;
  } catch {
    return { error: REDACTED, code: fallbackCode };
  }
}
