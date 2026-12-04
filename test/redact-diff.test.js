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

// Value shapes as a minimal cartesian product of first / middle / tail character, not a handful
// of hand-picked strings. The r4 round's B8 (`token=]S` leaked) slipped through because none of
// the hand-picked shapes started with `]` or `}`. The first character is the one that decides
// whether a value is a keyed block, so it must be enumerated: block openers `[`/`{`, the block
// closers `]`/`}`, the terminators `#`/`"`/`<`/`>`/`&`/space, and an ordinary `x`. The middle
// always carries a bracket so `value-with-bracket-inside` is covered, and the tail covers the
// terminators plus a plain character.
const FIRST_CHARS = [']', '}', '[', '{', '#', '"', '<', '>', '&', ' ', 'x'];
const MIDDLE_CHARS = [']', '}', '[', '{'];
const TAIL_CHARS = [' ', '&', '#', 'z'];

function buildShapes() {
  const shapes = [];
  for (const first of FIRST_CHARS) {
    for (const middle of MIDDLE_CHARS) {
      for (const tail of TAIL_CHARS) shapes.push(`${first}${MARKER}${middle}${tail}`);
    }
  }
  // Keep the earlier hand-picked shapes too (bare, quoted, Bearer, URL-ish).
  shapes.push(MARKER, `"${MARKER}"`, `Bearer ${MARKER}`, `${MARKER}.en/+=`);
  return shapes;
}

const VALUE_SHAPES = buildShapes();

const SEPARATORS = ['=', ':', '= ', ' : '];

// A case the current module redacts and r2 does not must fall into one of these reviewed
// improvements, each an r2 fail-open bug this PR fixes:
//   1. r2's header rule skipped a quoted value (`(?!["'])`), so a quoted Authorization leaked.
//   2. r2 excluded `}` from the bare value, so `token=}S` / `token=a}bS` leaked (N21).
//   3. r2 excluded `{` from the bare value, so a value containing `{` leaked when it was not a
//      valid JSON block.
//   4. r2's bare value ate the opening `[` and left the rest raw (`token=[…S` leaked); the
//      current module treats a `[`-leading value as a block and fails closed.
// The composite-plural keys (B6) are NOT here: r2 already redacted them, so r4 only restores
// parity, which the zero-regression assertion checks.
function isReviewedNewRedaction(key, shape) {
  if (/^(proxy-)?authorization$/i.test(key)) return true;
  return shape.startsWith('[') || /[{}]/.test(shape);
}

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
  const unreviewed = [];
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
        else if (!beforeSafe && afterSafe && !isReviewedNewRedaction(key, shape))
          unreviewed.push(input);
      }
    }
  }

  assert.equal(regressions.length, 0,
    `r2-safe cases leaked by the current module:\n${JSON.stringify(regressions.slice(0, 20), null, 2)}`);
  assert.equal(unreviewed.length, 0,
    `new redactions outside the reviewed set:\n${JSON.stringify(unreviewed.slice(0, 20), null, 2)}`);
  assert.ok(compared >= 10000, `corpus too small: ${compared}`);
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
