import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REDACTED, redactDeep, redactError, redactMaxDepth, redactText, redactUrl, sensitiveKey
} from '../src/redact.js';

// Seeds are split so this file never contains a literal that looks like a credential to a
// scanner, and so a failed assertion prints the seed it found instead of a truncated line.
const tok = suffix => `TOK_${suffix}`;

test('AC-01: redactUrl covers accesskey spelling variants', () => {
  for (const key of ['accesskey', 'access_key', 'accessKey', 'access%5Fkey', 'ACCESSKEY']) {
    const out = redactUrl(`https://e.org/x?${key}=${tok('A')}`);
    assert.match(out, /access[_%]?[kK]ey=redacted/i, `${key} -> ${out}`);
    assert.ok(!out.includes(tok('A')), `${key} leaked: ${out}`);
  }
});

test('AC-02: query, fragment and userinfo are redacted while ordinary fields survive', () => {
  const input = `https://user:pw@e.org/x?code=${tok('A')}&state=${tok('B')}` +
    `&csrf=${tok('C')}&statusCode=200&sortKey=name&coupon_code=SAVE10&sessionCount=3` +
    `#access_token=${tok('D')}&next=keep`;
  const out = redactUrl(input);
  assert.ok(!out.includes('user:pw@'), out);
  assert.ok(!out.includes(tok('A')), out);
  assert.ok(!out.includes(tok('B')), out);
  assert.ok(!out.includes(tok('C')), out);
  assert.ok(!out.includes(tok('D')), out);
  for (const kept of ['statusCode=200', 'sortKey=name', 'coupon_code=SAVE10',
    'sessionCount=3', 'next=keep']) assert.ok(out.includes(kept), `${kept} lost: ${out}`);
});

test('AC-02: repeated parameters are each redacted and their order kept', () => {
  const out = redactUrl(`https://e.org/x?token=${tok('A')}&q=1&token=${tok('B')}&q=2`);
  assert.equal(out,
    `https://e.org/x?token=${REDACTED}&q=1&token=${REDACTED}&q=2`);
});

test('AC-03: fragment route keeps its path and only query-shaped hashes change', () => {
  const route = redactUrl(`https://e.org/x#/route?xsec_token=${tok('A')}&keep=1`);
  assert.equal(route, `https://e.org/x#/route?xsec_token=${REDACTED}&keep=1`);
  assert.equal(redactUrl('https://e.org/x#section'), 'https://e.org/x#section');
  assert.equal(redactUrl('https://e.org/x#foo=bar'), 'https://e.org/x#foo=bar');
  // A path-shaped fragment cannot be told apart from a route; documented as out of scope.
  assert.equal(redactUrl(`https://e.org/x#/route/access_token=${tok('B')}`),
    `https://e.org/x#/route/access_token=${tok('B')}`);
});

test('AC-04: bare Bearer, Authorization and Cookie headers lose their values', () => {
  const bare = redactText(`request failed with Bearer ${tok('A')}, next=keep`);
  assert.equal(bare, 'request failed with Bearer redacted, next=keep');
  const auth = redactText(`Authorization: Bearer ${tok('B')}, next=keep`);
  assert.equal(auth, 'Authorization: redacted, next=keep');
  const cookie = redactText(`Cookie: session=${tok('C')}; theme=dark`);
  assert.equal(cookie, 'Cookie: redacted');
  assert.equal(redactText(`Proxy-Authorization: Basic ${tok('D')}`),
    'Proxy-Authorization: redacted');
  assert.equal(redactText(`Set-Cookie: sid=${tok('E')}; HttpOnly`), 'Set-Cookie: redacted');
});

test('AC-05: nested JSON is redacted as a whole value, including prose-embedded blocks', () => {
  const whole = redactText(JSON.stringify({
    token: { value: tok('A') },
    nested: { access_token: tok('B') },
    statusCode: 200,
    coupon_code: 'SAVE10'
  }));
  assert.deepEqual(JSON.parse(whole), {
    token: REDACTED, nested: { access_token: REDACTED },
    statusCode: 200, coupon_code: 'SAVE10'
  });
  assert.ok(!whole.includes(tok('A')) && !whole.includes(tok('B')), whole);

  const prose = redactText(`prefix {"token":{"value":"${tok('C')}"}} suffix`);
  assert.equal(prose, 'prefix {"token":"redacted"} suffix');

  // A sensitive key takes its whole object, so non-credential children go with it.
  assert.equal(redactText('{"token":{"inner":"keep"}}'), '{"token":"redacted"}');
  // The same block without a sensitive key keeps its structure.
  assert.equal(redactText('{"keep":{"inner":"keep"}}'), '{"keep":{"inner":"keep"}}');
  assert.equal(redactText(`{"token":["${tok('D')}"]}`), '{"token":"redacted"}');
  assert.equal(redactText('{"statusCode":200,"coupon_code":"SAVE10"}'),
    '{"statusCode":200,"coupon_code":"SAVE10"}');
});

test('AC-05: a non-JSON block under a sensitive key is still replaced', () => {
  const out = redactText(`token: {"value": ${tok('A')}, broken} next=keep`);
  assert.ok(!out.includes(tok('A')), out);
  assert.match(out, /token: redacted/);
  assert.match(out, /next=keep/);
});

test('AC-06: key=value and key:value forms are redacted with their delimiters kept', () => {
  const out = redactText(`details.token=${tok('A')} my_token=${tok('B')} auth_code=${tok('C')} ` +
    `token:"${tok('D')}" statusCode=200 sortKey=name`);
  for (const seed of ['A', 'B', 'C', 'D']) assert.ok(!out.includes(tok(seed)), out);
  assert.match(out, /details\.token=redacted/);
  assert.match(out, /my_token=redacted/);
  assert.match(out, /auth_code=redacted/);
  assert.match(out, /token:"redacted"/);
  assert.match(out, /statusCode=200/);
  assert.match(out, /sortKey=name/);
  assert.equal(redactText(`token="${tok('E')} ${tok('F')}" next=keep`), 'token="redacted" next=keep');
  assert.equal(redactText(`token='${tok('G')}' next=keep`), "token='redacted' next=keep");
  assert.equal(redactText(`sessionId: ${tok('H')}`), 'sessionId: redacted');
});

test('AC-07: redactDeep looks at keys as well as values and never mutates its input', () => {
  const input = {
    token: tok('A'),
    nested: { access_token: tok('B'), authorization: `Bearer ${tok('C')}` },
    code: tok('D'),
    statusCode: 200,
    coupon_code: 'SAVE10',
    sortKey: 'name',
    keep: ['ok', { token: tok('E') }]
  };
  const snapshot = JSON.stringify(input);
  const out = redactDeep(input);
  assert.deepEqual(out, {
    token: REDACTED,
    nested: { access_token: REDACTED, authorization: REDACTED },
    code: REDACTED,
    statusCode: 200,
    coupon_code: 'SAVE10',
    sortKey: 'name',
    keep: ['ok', { token: REDACTED }]
  });
  assert.equal(JSON.stringify(input), snapshot, 'input was mutated');
  assert.ok(!JSON.stringify(out).includes(tok('')));
});

test('AC-07: a sensitive key replaces an object or array wholesale', () => {
  assert.deepEqual(redactDeep({ token: { value: tok('A') } }), { token: 'redacted' });
  assert.deepEqual(redactDeep({ token: [tok('B')] }), { token: 'redacted' });
  assert.deepEqual(redactDeep({ token: null, tokens: undefined }),
    { token: null, tokens: undefined });
  assert.deepEqual(redactDeep({ tokenCount: 3, hasSecret: true, cookieCount: 2 }),
    { tokenCount: 3, hasSecret: true, cookieCount: 2 });
});

test('AC-08: arrays, depth, cycles and prototype keys are handled without throwing', () => {
  const array = [`token=${tok('A')}`, { token: tok('B') }, 'ok'];
  const arrayOut = redactDeep(array);
  assert.equal(arrayOut.length, 3);
  assert.deepEqual(arrayOut, ['token=redacted', { token: 'redacted' }, 'ok']);

  let deep = { leaf: 'ok' };
  for (let level = 0; level <= redactMaxDepth + 1; level += 1) deep = { child: deep };
  const deepOut = redactDeep(deep);
  let cursor = deepOut;
  let levels = 0;
  while (cursor && typeof cursor === 'object' && 'child' in cursor) {
    cursor = cursor.child;
    levels += 1;
  }
  assert.equal(levels, redactMaxDepth + 1);
  assert.equal(cursor, REDACTED);

  const cyclic = { keep: 'ok' };
  cyclic.self = cyclic;
  const cyclicOut = redactDeep(cyclic);
  assert.deepEqual(cyclicOut, { keep: 'ok', self: 'redacted' });
  assert.doesNotThrow(() => JSON.stringify(cyclicOut));

  const proto = JSON.parse('{"__proto__":{"polluted":true},"constructor":"value","keep":1}');
  const protoOut = redactDeep(proto);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(protoOut), Object.prototype);
  assert.equal(protoOut.keep, 1);
  assert.deepEqual(Object.keys(protoOut), ['__proto__', 'constructor', 'keep']);
  assert.equal(JSON.parse(JSON.stringify(protoOut)).__proto__.polluted, true);
  assert.doesNotThrow(() => JSON.stringify(protoOut));
});

test('AC-08: raw href carriers are dropped, not copied', () => {
  const out = redactDeep({ ok: true, rawHrefs: [tok('A')], _raws: { x: tok('B') } });
  assert.deepEqual(out, { ok: true });
});

test('AC-09: redactError keeps protocol fields and redacts message and details', () => {
  const error = Object.assign(
    new Error(`failed at https://e.org/x?code=${tok('A')}#access_token=${tok('B')}`),
    {
      code: 'ACTION_FAILED',
      hasSecret: true,
      details: {
        token: tok('C'),
        nested: { access_token: tok('D') },
        authorization: `Bearer ${tok('E')}`,
        code: tok('F'),
        url: `https://e.org/x?code=${tok('G')}#access_token=${tok('H')}`,
        note: 'ok'
      }
    }
  );
  const out = redactError(error);
  assert.equal(out.code, 'ACTION_FAILED');
  assert.equal(out.hasSecret, true);
  assert.match(out.error, /code=redacted/);
  assert.match(out.error, /access_token=redacted/);
  assert.deepEqual(out.details, {
    token: REDACTED,
    nested: { access_token: REDACTED },
    authorization: REDACTED,
    code: REDACTED,
    url: 'https://e.org/x?code=redacted#access_token=redacted',
    note: 'ok'
  });
  assert.ok(!JSON.stringify(out).includes(tok('')));
});

test('AC-09: redactError preserves the producer hasSecret flag and never invents one', () => {
  const withFalse = redactError(Object.assign(new Error('x'), { code: 'C', hasSecret: false }));
  assert.equal(withFalse.hasSecret, false);
  const without = redactError(Object.assign(new Error('x'), { code: 'C' }));
  assert.equal('hasSecret' in without, false);
  const fromString = redactError(`token=${tok('A')}`);
  assert.equal(fromString.code, 'ACTION_FAILED');
  assert.equal(fromString.error, 'token=redacted');
  const fallback = redactError(new Error('x'), 'CUSTOM');
  assert.equal(fallback.code, 'CUSTOM');
  assert.equal('details' in redactError(new Error('x')), false);
  assert.equal(redactError(Object.assign(new Error('x'), { details: null })).details, null);
  assert.equal(redactError(Object.assign(new Error('x'), { details: `token=${tok('B')}` }))
    .details, 'token=redacted');
});

test('AC-15: redaction runs before truncation, so a cut never leaves a token prefix', () => {
  const padding = 'a'.repeat(440);
  const message = `${padding}?code=${'S'.repeat(80)} then ${'b'.repeat(80)}`;
  const out = redactError(new Error(message));
  assert.equal(out.error.length, 500);
  assert.ok(!out.error.includes('S'.repeat(4)), 'truncation left a raw token run');
  assert.match(out.error, /code=redacted/);

  // A token beyond the 2048-character URL limit is redacted before any surface truncates.
  const longUrl = `https://e.org/x?pad=${'p'.repeat(2100)}&token=${tok('LONG')}`;
  const redacted = redactUrl(longUrl);
  assert.ok(!redacted.includes(tok('LONG')), 'token after position 2040 leaked');
  assert.ok(redacted.length > 2048);
});

test('AC-16: non-credential fields survive in URL, text, JSON and object form', () => {
  const kept = {
    coupon_code: 'SAVE10', statusCode: 200, status_code: 200, country_code: 'CN',
    sortKey: 'name', sort_key: 'name', sessionCount: 3, session_count: 3, keep: 1,
    design: 'ok', author: 'alice', monkey: 'business', hasSecret: true, tokenCount: 3,
    tokenType: 'opaque', tokenExpiry: '2026-12-05T00:00:00Z', secretCount: 0,
    secretDetected: false, cookieCount: 2, authStatus: 'ok',
    sessionExpiresAt: '2026-12-05T00:00:00Z'
  };
  const query = new URLSearchParams(kept).toString();
  const url = redactUrl(`https://e.org/x?${query}`);
  assert.equal(new URL(url).search, `?${query}`);

  const prose = Object.entries(kept).map(([key, value]) => `${key}=${value}`).join(' ');
  assert.equal(redactText(prose), prose);

  assert.deepEqual(redactDeep(kept), kept);
  assert.deepEqual(JSON.parse(redactText(JSON.stringify(kept))), kept);
});

test('AC-16: generic words only match as complete credential keys', () => {
  for (const key of ['design', 'author', 'signal', 'monkey', 'statusCode', 'sortKey',
    'sessionCount', 'coupon_code', 'country_code', 'zip_code', 'noteId', 'user_id', 'lang',
    'page', 'q', 'xsec_source', 'timestamp', 'hasToken', 'authCount'])
    assert.equal(sensitiveKey(key), false, `${key} must not be sensitive`);
  for (const key of ['token', 'tokens', 'access_token', 'accessToken', 'xsec_token',
    'my_token', 'refresh_tokens', 'auth', 'auth_code', 'auth_token', 'authorization',
    'session', 'sessionid', 'session_id', 'PHPSESSID', 'connect.sid', '_csrf', 'XSRF-TOKEN',
    'code', 'state', 'secret', 'client_secret', 'password', 'passwd', 'pwd', 'passcode',
    'api_key', 'apikey', 'x-api-key', 'accesskey', 'access_key', 'private_key', 'ticket',
    'sig', 'signature', 'jwt', 'cookie', 'nonce', 'otp', 'totp', 'cvv', 'cvc',
    'verification_code', 'mfa_code', 'security_code', 'oauth_state', 'sso', 'key', 'sid',
    'token_value', 'token_string', 'token_hash', 'token_secret', 'token_key',
    'access_token_value', 'tokenValue'])
    assert.equal(sensitiveKey(key), true, `${key} must be sensitive`);
});

test('AC-17: page prose is untouched; only credential-shaped text is redacted', () => {
  // The primitive is opt-in. Direct page bodies and titles are not passed through it; batch
  // snippets and digest/artifact copies are. Ordinary prose without a key/URL/Bearer stays.
  const prose = 'The token bucket refills at ten per second. Design notes by the author.';
  assert.equal(redactText(prose), prose);
  assert.equal(redactText('a normal sentence with https://e.org/x?q=1'),
    'a normal sentence with https://e.org/x?q=1');
  // A batch snippet does carry the key=value shape, so it is redacted before truncation.
  assert.equal(redactText(`token=${tok('PAGE')}`), 'token=redacted');
});

test('AC-18 host corpus: the shared key rule agrees across URL, text, JSON and objects', () => {
  // This is the host half of the extension parity corpus; T4 asserts the extension half.
  const url = redactUrl(`https://e.org/x?accesskey=${tok('A')}&access_key=${tok('B')}` +
    `&accessKey=${tok('C')}&code=${tok('D')}&state=${tok('E')}&csrf=${tok('F')}` +
    '&statusCode=200&coupon_code=SAVE10&sessionCount=3');
  for (const seed of ['A', 'B', 'C', 'D', 'E', 'F'])
    assert.ok(!url.includes(tok(seed)), `seed ${seed} leaked: ${url}`);
  for (const kept of ['statusCode=200', 'coupon_code=SAVE10', 'sessionCount=3'])
    assert.ok(url.includes(kept), `${kept} lost: ${url}`);

  // The same names agree in the other three shapes the host redacts.
  const pairs = { accesskey: tok('G'), access_key: tok('H'), accessKey: tok('I'),
    code: tok('J'), state: tok('K'), csrf: tok('L'), statusCode: 200, coupon_code: 'SAVE10' };
  const prose = Object.entries(pairs).map(([key, value]) => `${key}=${value}`).join(' ');
  const proseOut = redactText(prose);
  for (const seed of ['G', 'H', 'I', 'J', 'K', 'L'])
    assert.ok(!proseOut.includes(tok(seed)), `prose seed ${seed} leaked: ${proseOut}`);
  assert.match(proseOut, /statusCode=200/);
  assert.match(proseOut, /coupon_code=SAVE10/);

  const json = redactText(JSON.stringify(pairs));
  assert.deepEqual(JSON.parse(json), {
    accesskey: REDACTED, access_key: REDACTED, accessKey: REDACTED,
    code: REDACTED, state: REDACTED, csrf: REDACTED,
    statusCode: 200, coupon_code: 'SAVE10'
  });
  assert.deepEqual(redactDeep(pairs), {
    accesskey: REDACTED, access_key: REDACTED, accessKey: REDACTED,
    code: REDACTED, state: REDACTED, csrf: REDACTED,
    statusCode: 200, coupon_code: 'SAVE10'
  });
});

test('QA r1 B: indexed and plural keys are credentials in URL, object and JSON form', () => {
  // qs/PHP style: the same credential under an indexed name.
  const url = redactUrl('https://e.org/x?access_token[0]=A&xsec_token[0]=B&token[0]=C' +
    '&access_token_0=D');
  for (const seed of ['A', 'B', 'C', 'D'])
    assert.ok(!url.includes(`=${seed}`) && !url.includes(`%5D=${seed}`), `${seed}: ${url}`);
  for (const key of ['access_token[0]', 'xsec_token[0]', 'token[0]', 'access_token_0',
    'token_0', 'code_0', 'state_0'])
    assert.equal(sensitiveKey(key), true, `${key} must be sensitive`);

  const indexed = { 'access_token[0]': 'A', token_0: 'B', 'token[0][1]': 'C', code_0: 'D',
    state_0: 'E', keep: 1 };
  assert.deepEqual(redactDeep(indexed), {
    'access_token[0]': REDACTED, token_0: REDACTED, 'token[0][1]': REDACTED,
    code_0: REDACTED, state_0: REDACTED, keep: 1
  });
  const json = redactText('{"secrets":"A","codes":"B","keep":1}');
  assert.deepEqual(JSON.parse(json), { secrets: REDACTED, codes: 'B', keep: 1 });

  // Plural fallback is limited to strong segments (round-3 ruling): `secrets`/`cookies` are
  // credentials, while a generic complete key (`code`, `session`, `key`, `state`, `ticket`,
  // `sig`, `sso`) stays exact-only so protocol field names survive.
  for (const key of ['secrets', 'passwords', 'cookies', 'apiKeys', 'accessTokens',
    'privateKeys', 'accessKeys', 'access_tokens'])
    assert.equal(sensitiveKey(key), true, `${key} must be sensitive`);
  for (const key of ['sessions', 'keys', 'codes', 'states', 'tickets', 'sigs', 'ssos'])
    assert.equal(sensitiveKey(key), false, `${key} must not be sensitive`);

  // Plural forms must not drag the non-credential corpus along.
  for (const key of ['statusCode', 'sortKey', 'coupon_code', 'sessionCount', 'country_code',
    'tokenCount', 'tokenType', 'hasSecrets', 'tokenCounts', 'statuses', 'estates'])
    assert.equal(sensitiveKey(key), false, `${key} must not be sensitive`);
});

test('QA r1 N1: a valid JSON block stays parseable and keeps non-credential fields', () => {
  const out = redactText('prefix {"note":"Authorization: Bearer SEED","keep":1} suffix');
  assert.equal(out, 'prefix {"note":"Authorization: ' + REDACTED + '","keep":1} suffix');
  const parsed = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
  assert.deepEqual(parsed, { note: `Authorization: ${REDACTED}`, keep: 1 });
});

test('QA r1 N6: a sensitive key assigned a JSON block is redacted', () => {
  assert.equal(redactText('token={"value":"SEED"}'), `token=${REDACTED}`);
  assert.equal(redactText('token={"value": SEED}'), `token=${REDACTED}`);
  assert.equal(redactText('token = {"value":"SEED"}'), `token = ${REDACTED}`);
});

test('QA r2 B1: a quoted header value is fully redacted, never partially', () => {
  const cases = [
    ['Authorization: Bearer "MARKER99"', `Authorization: ${REDACTED}`],
    ['Authorization: Basic "MARKER99"', `Authorization: ${REDACTED}`],
    ['proxy-authorization: Bearer "MARKER99"', `proxy-authorization: ${REDACTED}`],
    ['Authorization: Bearer "MARKER99", next=keep', `Authorization: ${REDACTED}, next=keep`],
    ['AUTHORIZATION: "MARKER99"', `AUTHORIZATION: ${REDACTED}`],
    ['authorization = \'MARKER99\'', `authorization = ${REDACTED}`]
  ];
  for (const [input, expected] of cases) {
    const out = redactText(input);
    assert.equal(out, expected);
    assert.ok(!out.includes('MARKER99'), `${input} leaked: ${out}`);
  }
});

test('QA r2 B2: an array literal under a sensitive key is replaced whole', () => {
  const cases = [
    'token=[{"a":"MARKER99"}]',
    'token=["MARKER99"]',
    'token=[["MARKER99"]]',
    'token: ["MARKER99"]',
    'access_token=[{"a":"MARKER99"}]',
    'tokens=[{"a":"MARKER99"}]',
    'token=[MARKER99]'
  ];
  for (const input of cases) {
    const out = redactText(input);
    assert.ok(!out.includes('MARKER99'), `${input} leaked: ${out}`);
    assert.match(out, /^(token|access_token|tokens)\s*[:=]\s*redacted$/, `${input} -> ${out}`);
  }
});

test('QA r2 B3: plural fallback does not turn protocol field names into credentials', () => {
  // `open_many.sessions`, `steps[].result.sessions` and the `keys` schema are structure, not
  // secrets; AC-19 requires their keys and array lengths to survive.
  const value = {
    ok: true,
    sessions: [{ id: 's1' }],
    count: 1,
    keys: ['a'],
    codes: ['OK'],
    states: [],
    tickets: [],
    sigs: []
  };
  const out = redactDeep(value);
  assert.deepEqual(out, value);
  assert.equal(Array.isArray(out.sessions), true);
  assert.equal(out.sessions.length, 1);
  assert.equal(JSON.stringify(out), JSON.stringify(value));
  for (const key of ['sessions', 'keys', 'codes', 'states', 'tickets', 'sigs', 'ssos'])
    assert.equal(sensitiveKey(key), false, `${key} must not be sensitive`);
  for (const key of ['secrets', 'passwords', 'cookies', 'apiKeys', 'accessTokens',
    'privateKeys', 'accessKeys'])
    assert.equal(sensitiveKey(key), true, `${key} must be sensitive`);
});

test('QA r2 B4: a JSON block is masked before the prose passes, so Cookie cannot break it', () => {
  // Each input is prose around one or more JSON blocks; every block must stay parseable and
  // keep its non-credential fields, and no seed may survive.
  const cases = [
    'prefix {"note":"Cookie: MARKER99","keep":1} suffix',
    'prefix {"note":"Set-Cookie: MARKER99","keep":1} suffix',
    'prefix {"note":"cookie: MARKER99","keep":1} suffix',
    'prefix {"note":"Authorization: Bearer MARKER99","keep":1} suffix',
    '{"note":"Cookie: MARKER99","keep":1}',
    'a {"x":{"note":"Cookie: MARKER99"},"keep":1} b {"y":"Set-Cookie: MARKER98","k":2} c'
  ];
  for (const input of cases) {
    const out = redactText(input);
    assert.ok(!/MARKER9\d/.test(out), `${input} leaked: ${out}`);
    const blocks = out.match(/\{[\s\S]*?\}(?=\s|$|\s[a-z])/g) || [];
    assert.ok(blocks.length > 0, `no block found in ${out}`);
    for (const block of blocks) assert.doesNotThrow(() => JSON.parse(block), `${block}`);
    assert.match(out, /keep|"k":2/, `${input} lost its fields: ${out}`);
  }
  const multi = redactText('a {"note":"Cookie: X1","keep":1} b {"y":"Set-Cookie: X2","k":2} c');
  assert.equal(multi, `a {"note":"Cookie: ${REDACTED}","keep":1} b ` +
    `{"y":"Set-Cookie: ${REDACTED}","k":2} c`);
});

test('QA r2 N15: a sentinel that appears in the input cannot splice a raw block back', () => {
  // The old scheme was `\u0000N\u0000`; a page body containing it would collide and could
  // pull a raw block into the output. The current sentinel is chosen to be absent from input.
  const input = 'before \u00000\u0000 after token: {"a": SEED, broken}';
  const out = redactText(input);
  assert.ok(!out.includes('SEED'), out);
  // The typed sentinel survives verbatim instead of being replaced by a block.
  assert.ok(out.includes('\u00000\u0000'), JSON.stringify(out));
  assert.ok(out.includes('before '), out);
  assert.ok(out.includes(' after '), out);
});

test('QA r1 N2: functions are replaced, never executed or carried into JSON', () => {
  const value = { data: { toJSON() { return 'SEED'; }, keep: 1 } };
  const out = redactDeep(value);
  assert.equal(typeof out.data.toJSON, 'string');
  assert.equal(out.data.toJSON, REDACTED);
  assert.equal(out.data.keep, 1);
  assert.doesNotThrow(() => JSON.stringify(out));
  assert.ok(!JSON.stringify(out).includes('SEED'));
  assert.equal(redactDeep({ fn() { return 1; } }).fn, REDACTED);
});

test('QA r1 N3: hostile getters fail closed instead of throwing', () => {
  const hostileMessage = { code: 'C', get message() { throw new Error('boom'); } };
  assert.deepEqual(redactError(hostileMessage), { error: REDACTED, code: 'C' });

  const hostileDetails = Object.assign(new Error('plain'), { code: 'D' });
  Object.defineProperty(hostileDetails, 'details', {
    enumerable: true, get() { throw new Error('boom'); }
  });
  assert.deepEqual(redactError(hostileDetails), { error: 'plain', code: 'D' });

  assert.doesNotThrow(() => redactError({ get message() { throw new Error('x'); } }));
});

test('QA r1 N4: redactError is idempotent and does not blank an already redacted error', () => {
  const once = redactError(Object.assign(new Error(`token=${tok('A')}`), {
    code: 'C', hasSecret: true, details: { token: tok('B') }
  }));
  assert.equal(once.error, `token=${REDACTED}`);
  const twice = redactError(once);
  assert.deepEqual(twice, once);
  assert.equal(twice.error, `token=${REDACTED}`);
});

test('failure paths: bad input is returned safely and never throws', () => {
  assert.equal(redactUrl(undefined), undefined);
  assert.equal(redactUrl(null), null);
  assert.equal(redactUrl('not a url'), 'not a url');
  assert.equal(redactUrl('/x?token=abc'), '/x?token=abc');
  assert.equal(redactUrl('javascript:alert(1)'), 'javascript:alert(1)');
  assert.equal(redactUrl('data:text/html,x'), 'data:text/html,x');
  assert.equal(redactUrl('mailto:a@b.test?token=abc'), 'mailto:a@b.test?token=abc');
  // Path segments are explicitly out of scope (C9).
  assert.equal(redactUrl(`https://e.org/notes/${tok('PATH')}`),
    `https://e.org/notes/${tok('PATH')}`);

  assert.equal(redactText(undefined), '');
  assert.equal(redactText(null), '');
  assert.equal(redactText(42), '42');
  assert.equal(redactText('{"broken": '), '{"broken": ');
  assert.equal(redactText('{not json}'), '{not json}');
  assert.equal(redactText(''), '');

  assert.equal(redactDeep(undefined), undefined);
  assert.equal(redactDeep(null), null);
  assert.equal(redactDeep(7), 7);
  assert.equal(redactDeep(true), true);
  assert.deepEqual(redactDeep({}), {});
  assert.doesNotThrow(() => redactText({ toString() { throw new Error('no'); } }));
});

test('redaction is idempotent for text, deep values and errors', () => {
  const once = redactDeep({ token: tok('A'), keep: { token: tok('B') }, statusCode: 200 });
  assert.deepEqual(redactDeep(once), once);
  const text = `token=${tok('A')} Bearer ${tok('B')} https://e.org/x?code=${tok('C')}`;
  assert.equal(redactText(redactText(text)), redactText(text));
  const error = redactError(Object.assign(new Error(`token=${tok('D')}`), {
    code: 'C', hasSecret: true, details: { token: tok('E') }
  }));
  assert.equal(redactText(error.error), error.error);
  assert.deepEqual(redactDeep(error.details), error.details);
  assert.equal(error.code, 'C');
  assert.equal(error.hasSecret, true);
});

test('a body with thousands of small JSON blocks stays linear', () => {
  // Restoring blocks one sentinel at a time used to rescan the whole string per block.
  const body = '{"keep":1} '.repeat(8000);
  const started = performance.now();
  const out = redactText(body);
  const elapsed = performance.now() - started;
  assert.ok(out.startsWith('{"keep":1} '), out.slice(0, 20));
  assert.ok(elapsed < 500, `8000 blocks took ${elapsed.toFixed(1)} ms`);
});

test('100 KB of text redacts well under the budget', () => {
  const unit = `lorem ipsum token=${tok('BIG')} dolor sit amet https://e.org/x?code=${tok('URL')} `;
  const body = unit.repeat(Math.ceil(100 * 1024 / unit.length)).slice(0, 100 * 1024);
  const started = performance.now();
  const out = redactText(body);
  const elapsed = performance.now() - started;
  assert.ok(!out.includes(tok('BIG')));
  assert.ok(!out.includes(tok('URL')));
  // Development target is 50 ms; the bound is looser so a shared CI runner is not flaky.
  assert.ok(elapsed < 500, `100 KB took ${elapsed.toFixed(1)} ms`);
});

test('hostile shapes stay linear: long runs and deep nesting do not blow up', () => {
  // Each of these used to turn the key patterns quadratic (tens of seconds for 100 KB).
  const shapes = [
    'x'.repeat(100 * 1024),
    'a'.repeat(100 * 1024) + '{"token":"SECRET_TAIL"}',
    '"'.repeat(100 * 1024),
    '{'.repeat(50 * 1024) + '}'.repeat(50 * 1024),
    '['.repeat(50 * 1024) + ']'.repeat(50 * 1024),
    'prefix ' + '{"a":'.repeat(4000) + '1' + '}'.repeat(4000) + ' suffix',
    'token= ' + '{"a": '.repeat(8000),
    'token=' + 'A'.repeat(100 * 1024)
  ];
  for (const shape of shapes) {
    const started = performance.now();
    const out = redactText(shape);
    const elapsed = performance.now() - started;
    assert.equal(typeof out, 'string');
    assert.ok(elapsed < 1000, `${shape.slice(0, 12)}… took ${elapsed.toFixed(1)} ms`);
  }
  assert.ok(!redactText(shapes[1]).includes('SECRET_TAIL'));
  assert.equal(redactText(`token=${'A'.repeat(100 * 1024)}`), `token=${REDACTED}`);
  // An unclosed block under a sensitive key is replaced through the end (fail closed).
  assert.equal(redactText('token: {value: SECRET'), `token: ${REDACTED}`);
});

test('QA r3 B5: a bracket inside a bare value does not truncate it', () => {
  // The bracket exclusion added for B2 truncated the value at the first bracket and left the
  // rest (including a secret) raw. Brackets are special only at the start of a value, where
  // the keyed-block rule takes over.
  const cases = [
    ['token=abc]S3CR3T', `token=${REDACTED}`],
    ['token=abc[S', `token=${REDACTED}`],
    ['token=a]bSc', `token=${REDACTED}`],
    ['password=p@ss]wordS', `password=${REDACTED}`],
    ['token: abc]S', `token: ${REDACTED}`],
    ['read failed: token=abc]S', `read failed: token=${REDACTED}`]
  ];
  for (const [input, expected] of cases) {
    const out = redactText(input);
    assert.equal(out, expected, `${input} -> ${out}`);
    assert.ok(!/S3CR3T|abc\[S|bSc|wordS|abc\]S/.test(out), `${input} leaked: ${out}`);
  }
  // B2 still holds: a value that *starts* with a bracket is a keyed block, replaced whole.
  for (const input of ['token=[{"a":"S3CR3T"}]', 'token=["S3CR3T"]', 'token: ["S3CR3T"]']) {
    const out = redactText(input);
    assert.ok(!out.includes('S3CR3T'), `${input} leaked: ${out}`);
    assert.match(out, /^token\s*[:=]\s*redacted$/, `${input} -> ${out}`);
  }
});

test('QA r3 B6: composite credential keys match in the plural, in every form', () => {
  // B3 removed the plural exact path to protect `sessions`/`keys`; that also dropped composite
  // credentials like `verification_codes`. The plural is now accepted for composite keys only.
  const keys = ['verification_codes', 'session_keys', 'encryption_keys', 'signing_keys',
    'master_keys', 'ticket_ids', 'access_key_ids', 'accesskeyids', 'aws_access_key_ids',
    'mfa_codes', 'security_codes', 'oauth_states', 'token_values', 'token_strings',
    'token_hashes', 'token_keys', 'connect_sids', 'sids'];
  for (const key of keys) {
    assert.equal(sensitiveKey(key), true, `${key} must be sensitive`);
    const deep = redactDeep({ [key]: ['SEED'] });
    assert.deepEqual(deep, { [key]: REDACTED }, `${key} object form: ${JSON.stringify(deep)}`);
    const url = redactUrl(`https://e.org/x?${key}=SEED&keep=1`);
    assert.ok(!url.includes('SEED'), `${key} URL form leaked: ${url}`);
    assert.match(url, /keep=1/, `${key} URL lost keep: ${url}`);
    const text = redactText(`${key}=SEED keep=1`);
    assert.ok(!text.includes('SEED'), `${key} text form leaked: ${text}`);
    assert.match(text, /keep=1/, `${key} text lost keep: ${text}`);
  }
  // The protocol plurals and the false-positive corpus still survive.
  for (const key of ['sessions', 'keys', 'codes', 'states', 'tickets', 'sigs', 'ssos',
    'statusCode', 'sortKey', 'coupon_code', 'sessionCount', 'country_code', 'tokenCount',
    'tokenType', 'tokenExpiry', 'secretCount', 'cookieCount', 'authStatus', 'sessionExpiresAt',
    'hasSecrets', 'tokenCounts', 'statuses', 'estates', 'designs', 'authors', 'monkeys',
    'signals'])
    assert.equal(sensitiveKey(key), false, `${key} must not be sensitive`);
});

test('QA r3 B7: the sentinel scan is linear on a long NUL run', () => {
  // `while (text.includes(prefix)) prefix += '\0'` was quadratic: 100 KB of NUL took ~1.2 s.
  const started = performance.now();
  const out = redactText('\u0000'.repeat(100 * 1024) + 'x');
  const elapsed = performance.now() - started;
  assert.equal(out, '\u0000'.repeat(100 * 1024) + 'x');
  assert.ok(elapsed < 500, `100 KB NUL took ${elapsed.toFixed(1)} ms`);
  // Correctness of the N15 guarantee is unchanged: a typed sentinel stays verbatim, and a
  // block is not spliced in its place.
  const collision = redactText('before \u00000\u0000 after token: {"a": SEED, broken}');
  assert.ok(!collision.includes('SEED'), collision);
  assert.ok(collision.includes('\u00000\u0000'), JSON.stringify(collision));
});

test('QA r4 B8: a value that starts with a block closer is still an ordinary value', () => {
  // Only `[`/`{` open a keyed block. Excluding `]`/`}` from the first character dropped the
  // whole match, so `token=]S3CR3T` leaked. A closer at the start is an ordinary value.
  const cases = [
    ['token=]S3CR3T', `token=${REDACTED}`],
    ['token=}S3CR3T', `token=${REDACTED}`],
    ['token=]S3CR3T]', `token=${REDACTED}`],
    ['token: ]S3CR3T', `token: ${REDACTED}`],
    ['token: }S3CR3T', `token: ${REDACTED}`],
    ['token = ]S3CR3T', `token = ${REDACTED}`]
  ];
  for (const [input, expected] of cases) {
    const out = redactText(input);
    assert.equal(out, expected, `${input} -> ${out}`);
    assert.ok(!out.includes('S3CR3T'), `${input} leaked: ${out}`);
  }
  // Openers still enter the block path (B2), and a bracket inside a value still runs on (B5).
  for (const input of ['token=[{"a":"S3CR3T"}]', 'token={"a":"S3CR3T"}',
    'token=["S3CR3T"]', 'token: ["S3CR3T"]', 'access_token=[{"a":"S3CR3T"}]',
    'tokens=[{"a":"S3CR3T"}]'])
    assert.ok(!redactText(input).includes('S3CR3T'), `${input} leaked: ${redactText(input)}`);
  for (const input of ['token=abc]S3CR3T', 'token=abc[S3CR3T', 'password=p@ss]wordS'])
    assert.ok(!redactText(input).includes('S3CR3T') && !redactText(input).includes('wordS'),
      `${input} leaked: ${redactText(input)}`);
  // Non-credential values keep their brackets untouched.
  for (const input of ['note=[1,2]', 'list=[a,b]', 'keep=1']) assert.equal(redactText(input), input);
});

test('QA r4 B9: the sentinel stays fixed-length when a long NUL run meets many blocks', () => {
  // B7's prefix was "longest NUL run + 1", so a long NUL run multiplied by the block count blew
  // up the output: 10 K NUL + 8000 blocks took ~1.2 s. The sentinel now uses a fixed-length
  // delimiter chosen to be absent from the input.
  const started = performance.now();
  const out = redactText('\u0000'.repeat(10000) + '{"keep":1} '.repeat(8000));
  const elapsed = performance.now() - started;
  assert.ok(out.startsWith('\u0000'.repeat(10000)), out.slice(0, 20));
  assert.ok(out.includes('{"keep":1}'), 'blocks were not restored');
  assert.ok(elapsed < 500, `10 K NUL + 8000 blocks took ${elapsed.toFixed(1)} ms`);
  // N15 still holds for typed sentinels of several NUL lengths.
  for (const n of [1, 2, 3, 5, 10]) {
    const typed = '\u0000'.repeat(n) + '0' + '\u0000'.repeat(n);
    const result = redactText(`before ${typed} after token: {"a": SEED, broken}`);
    assert.ok(!result.includes('SEED'), `n=${n} leaked: ${result}`);
    assert.ok(result.includes(typed), `n=${n} sentinel not preserved: ${JSON.stringify(result)}`);
  }
});
