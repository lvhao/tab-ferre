// Differential regression gate for the redaction core.
//
// The r2 -> r3 round fixed one blocker and silently reopened two others (B5 bracket truncation,
// B6 composite-plural keys); the ordinary unit tests stayed green because none of them paired a
// credential key with a value shape that triggered the regression. This gate pins the fix by
// running every corpus case through both the r2 baseline and the current module and asserting:
//
//   1. Zero regression: if r2 did not leak the marker, the current module must not leak it.
//   2. Monotonic coverage: the set of cases the current module redacts is a superset of r2's.
//   3. Any case the current module redacts but r2 did not is on the reviewed allowlist below.
//
// The baseline is a frozen copy of `src/redact.js` at ff7e8c3, kept only for this comparison and
// never imported by runtime code. It is not a package file (`files` omits `test/`).

import assert from 'node:assert/strict';
import test from 'node:test';
import * as current from '../src/redact.js';
import * as baseline from './fixtures/redact-r2-baseline.js';

// A marker that cannot be a substring of any key, separator or the trailing `keep=1`, so
// "output contains marker" means exactly "this case leaked its value".
const MARKER = 'Zq7Xseed';

// Credential keys the two modules are expected to agree on. The protocol plurals
// (`sessions`/`keys`/`codes`/`states`/`tickets`/`sigs`/`ssos`) are deliberately NOT here: r3
// narrowed them to non-credentials on purpose (B3 ruling), so they are asserted separately as
// "must stay unredacted" rather than folded into the no-regression set.
const CREDENTIAL_KEYS = [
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

// Value shapes that exercise every terminator the prose rules care about: brackets mid-value
// (B5), braces, quotes, the `&`/`,`/`;`/space terminators, a URL-ish suffix and a Bearer scheme.
const VALUE_SHAPES = [
  MARKER, `${MARKER}]tail`, `${MARKER}[tail`, `a]${MARKER}`, `p@ss]${MARKER}`,
  `x{${MARKER}}y`, `abc]${MARKER}[def`, `${MARKER},x;y`, `${MARKER} b`, `${MARKER}&z=1`,
  `"${MARKER}"`, `${MARKER}.en/+=`, `Bearer ${MARKER}`
];

const SEPARATORS = ['=', ':', '= ', ' : '];

// Cases the current module redacts and r2 does not. Each must be a reviewed improvement, not an
// accidental widening. r2's header rule skipped a quoted value (`(?!["'])`), so a quoted
// Authorization value leaked in r2 and is fixed now. The composite-plural keys (B6) are NOT
// here: r2 already redacted them via its singularCandidates exact path, so r4 only restores
// parity, which the zero-regression assertion checks.
const NEWLY_REDACTED = new Set([
  `authorization= "${MARKER}" keep=1`,
  `authorization : "${MARKER}" keep=1`
]);

function leaks(output, marker) {
  return String(output).includes(marker);
}

function runText(input) {
  return { before: baseline.redactText(input), after: current.redactText(input) };
}

function runDeep(value) {
  return { before: baseline.redactDeep(value), after: current.redactDeep(value) };
}

function runUrl(value) {
  return { before: baseline.redactUrl(value), after: current.redactUrl(value) };
}

test('differential gate: the current redactor never leaks a value r2 kept safe', () => {
  const regressions = [];
  const newly = [];
  let compared = 0;

  for (const key of CREDENTIAL_KEYS) {
    for (const shape of VALUE_SHAPES) {
      for (const separator of SEPARATORS) {
        const input = `${key}${separator}${shape} keep=1`;
        const { before, after } = runText(input);
        compared += 1;
        const beforeSafe = !leaks(before, MARKER);
        const afterSafe = !leaks(after, MARKER);
        if (beforeSafe && !afterSafe) regressions.push({ input, before, after });
        if (!beforeSafe && afterSafe) newly.push(input);
      }
    }
  }

  assert.equal(regressions.length, 0,
    `r2-safe cases leaked by the current module:\n${JSON.stringify(regressions.slice(0, 20), null, 2)}`);
  // Monotonic coverage: every case r2 redacted, the current module redacts too. (The zero-
  // regression check above already implies this per case; this keeps the invariant explicit.)
  for (const input of newly) assert.ok(NEWLY_REDACTED.has(input),
    `unreviewed new redaction: ${JSON.stringify(input)}`);
  assert.ok(compared >= 500, `corpus too small: ${compared}`);
});

test('differential gate: object, URL and JSON forms have no regression either', () => {
  const regressions = [];
  for (const key of CREDENTIAL_KEYS) {
    const object = runDeep({ [key]: [MARKER], keep: 1 });
    if (!leaks(JSON.stringify(object.before), MARKER) && leaks(JSON.stringify(object.after), MARKER))
      regressions.push({ form: 'object', key });

    const url = runUrl(`https://e.org/x?${key}=${MARKER}&keep=1`);
    if (!leaks(url.before, MARKER) && leaks(url.after, MARKER))
      regressions.push({ form: 'url', key });

    const json = JSON.stringify({ [key]: MARKER, keep: 1 });
    const parsed = runText(json);
    if (!leaks(parsed.before, MARKER) && leaks(parsed.after, MARKER))
      regressions.push({ form: 'json', key });
  }
  assert.equal(regressions.length, 0, JSON.stringify(regressions, null, 2));
});

test('differential gate: the protocol plurals stay unredacted (the intentional r2 difference)', () => {
  // These are the only keys the current module treats differently from r2, and it is on
  // purpose: `open_many.sessions`, `steps[].result.sessions` and the `keys` schema are
  // structure AC-19 requires to survive. They must remain redacted-free in every form.
  for (const key of ['sessions', 'keys', 'codes', 'states', 'tickets', 'sigs', 'ssos']) {
    assert.deepEqual(current.redactDeep({ [key]: [MARKER] }), { [key]: [MARKER] }, `${key} object`);
    assert.equal(current.redactText(`${key}=${MARKER}`), `${key}=${MARKER}`, `${key} text`);
    assert.equal(current.redactUrl(`https://e.org/x?${key}=${MARKER}`),
      `https://e.org/x?${key}=${MARKER}`, `${key} url`);
  }
});

test('differential gate: the corpus runs well under the suite budget', () => {
  // The gate is O(keys x shapes x separators) on a small corpus; keep it cheap enough to run on
  // every `npm test`. A regression that reintroduces a superlinear path would blow this bound.
  const started = performance.now();
  for (const key of CREDENTIAL_KEYS.slice(0, 20)) {
    for (const shape of VALUE_SHAPES) runText(`${key}=${shape} keep=1`);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `gate sample took ${elapsed.toFixed(1)} ms`);
});
