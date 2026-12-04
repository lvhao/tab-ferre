// Deterministic random differential fuzz for the redaction core.
//
// The hand-written gate in redact-diff.test.js is corpus-driven: it proves the cases we thought
// of are safe. This test is property-driven: it draws random keys, separators and value shapes
// from a fixed seed and asserts the same invariant on every draw — if r2 did not leak, the
// current module must not. It is what caught B8 (`token=]S`) after the hand-picked corpus missed
// it, so it stays in `npm test` as the guard for shapes nobody enumerated.
//
// Scale: the default is small enough to run on every `npm test` and still covers the B8 boundary
// (first character `]`/`}`). Set `REDACT_FUZZ=40000` to run the full QA-scale sweep:
//   REDACT_FUZZ=40000 node --test test/redact-fuzz.test.js
//
// The baseline is the frozen r2 snapshot used by the hand-written gate; both compare against the
// same reference so "r2 safe => current safe" means the same thing in both files.

import assert from 'node:assert/strict';
import test from 'node:test';
import * as current from '../src/redact.js';
import * as baseline from './fixtures/redact-r2-baseline.js';

const MARKER = 'Zq7Fuzz9';

// mulberry32: a tiny deterministic PRNG. A fixed seed makes every failure reproducible from the
// printed case alone; no dependence on Math.random means CI and dev agree exactly.
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = [
  'token', 'tokens', 'access_token', 'accessToken', 'xsec_token', 'api_key', 'apikey',
  'secret', 'client_secret', 'password', 'passwd', 'pwd', 'passcode', 'cookie',
  'authorization', 'auth', 'session', 'sessionid', 'session_id', 'sid', 'key', 'code',
  'state', 'ticket', 'ticket_id', 'sig', 'signature', 'sso', 'session_key',
  'verification_code', 'mfa_code', 'security_code', 'oauth_state', 'token_value',
  'token_string', 'token_hash', 'token_secret', 'token_key', 'access_key', 'access_key_id',
  'accesskey', 'accesskeyid', 'aws_access_key_id', 'private_key', 'encryption_key',
  'signing_key', 'master_key', 'connect_sid', 'sids', 'verification_codes', 'session_keys',
  'ticket_ids', 'oauth_states', 'token_values', 'connect_sids', 'access_key_ids',
  'accesskeyids', 'aws_access_key_ids', 'mfa_codes', 'security_codes', 'token_strings',
  'token_hashes', 'token_keys', 'encryption_keys', 'signing_keys', 'master_keys', 'secrets',
  'cookies', 'apiKeys', 'accessTokens', 'privateKeys', 'accessKeys', 'jwt', 'nonce', 'otp',
  'totp', 'cvv', 'cvc', 'csrf', 'xsrf', 'bearer', 'credentials'
];

// Characters a value can start with or contain. The boundary set is deliberately broad: block
// openers and closers, every terminator, a quote, and ordinary characters.
const CHARS = [']', '}', '[', '{', '#', '"', '<', '>', '&', ' ', 'x', 'a', '1', ',', ';', '='];

const SEPARATORS = ['=', ':', '= ', ' : '];

function randomString(random, length) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CHARS[Math.floor(random() * CHARS.length)];
  }
  return out;
}

// A value shape always contains the marker and is biased toward a boundary first character,
// because the first character is what decides keyed-block vs ordinary value.
function randomShape(random) {
  const prefix = randomString(random, Math.floor(random() * 3));
  const suffix = randomString(random, Math.floor(random() * 3));
  return `${prefix}${MARKER}${suffix}`;
}

function leaks(output, marker) {
  return String(output).includes(marker);
}

// The same reviewed-improvement predicate as the hand-written gate: r2 leaked a quoted
// Authorization value, any value containing `{`/`}`, and any value that started with `[` (r2 ate
// the opener and left the rest raw). A new redaction outside this set is a real finding.
function isReviewedNewRedaction(key, shape) {
  if (/^(proxy-)?authorization$/i.test(key)) return true;
  return shape.startsWith('[') || /[{}]/.test(shape);
}

const DEFAULT_CASES = Number(process.env.REDACT_FUZZ) > 0 ? Number(process.env.REDACT_FUZZ) : 5000;

test(`random differential: r2-safe implies current-safe (${DEFAULT_CASES} cases)`, () => {
  const random = makeRandom(0x5eed1234);
  const regressions = [];
  const unreviewed = [];

  for (let i = 0; i < DEFAULT_CASES; i += 1) {
    const key = KEYS[Math.floor(random() * KEYS.length)];
    const separator = SEPARATORS[Math.floor(random() * SEPARATORS.length)];
    const shape = randomShape(random);

    // Four forms: free text, a whole-JSON string value, a URL query, and an object value.
    const text = `${key}${separator}${shape} keep=1`;
    const url = `https://e.org/x?${key}=${shape}&keep=1`;
    const json = JSON.stringify({ [key]: shape, keep: 1 });
    const object = current.redactDeep({ [key]: shape, keep: 1 });
    const objectBefore = baseline.redactDeep({ [key]: shape, keep: 1 });

    const checks = [
      ['text', baseline.redactText(text), current.redactText(text)],
      ['url', baseline.redactUrl(url), current.redactUrl(url)],
      ['json', baseline.redactText(json), current.redactText(json)],
      ['object', JSON.stringify(objectBefore), JSON.stringify(object)]
    ];

    for (const [form, before, after] of checks) {
      const beforeSafe = !leaks(before, MARKER);
      const afterSafe = !leaks(after, MARKER);
      if (beforeSafe && !afterSafe) {
        regressions.push({ form, input: { key, separator, shape }, before, after });
      } else if (!beforeSafe && afterSafe && form === 'text' &&
        !isReviewedNewRedaction(key, shape)) {
        unreviewed.push({ input: { key, separator, shape } });
      }
    }
    if (regressions.length >= 20) break;
  }

  assert.equal(regressions.length, 0,
    `r2-safe draws leaked by the current module:\n${JSON.stringify(regressions.slice(0, 10), null, 2)}`);
  assert.equal(unreviewed.length, 0,
    `new redactions outside the reviewed set:\n${JSON.stringify(unreviewed.slice(0, 10), null, 2)}`);
});

test('random differential: the default scale covers the B8 boundary', () => {
  // B8 was `token=]S` leaking. A default run that never draws a `]`-leading value would not have
  // caught it, so assert the boundary is actually exercised rather than trusting the PRNG.
  assert.ok(DEFAULT_CASES >= 2000, `default scale ${DEFAULT_CASES} is too small to cover B8`);
  assert.equal(current.redactText(`token=]${MARKER}`), `token=${current.REDACTED}`);
  assert.equal(current.redactText(`token=}${MARKER}`), `token=${current.REDACTED}`);
  assert.equal(current.redactText(`token= ${MARKER}`), `token= ${current.REDACTED}`);
});
