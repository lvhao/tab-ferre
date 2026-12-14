import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyChallenge } from '../extension/policy.js';
import { createHandoffTokens, handoffTokenTtlMs } from '../src/handoff-token.js';
import { createWorkspace } from '../src/workspace.js';
import { createSafety } from '../src/safety.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const owner = 'a'.repeat(32);

test('classifyChallenge maps each signal family to its tier', () => {
  assert.deepEqual(classifyChallenge({}), { tier: 0, kinds: [], confidence: 'high' });
  assert.deepEqual(classifyChallenge({ text: 'Page loaded normally' }), { tier: 0, kinds: [], confidence: 'high' });

  const slider = classifyChallenge({ text: '请按住滑块，拖动到最右边' });
  assert.equal(slider.tier, 2);
  assert.ok(slider.kinds.includes('slider'));
  assert.equal(classifyChallenge({ dom: { slider: true } }).tier, 2);
  assert.equal(classifyChallenge({ title: '安全验证' }).tier, 2);
  assert.equal(classifyChallenge({ dom: { captcha: true } }).tier, 2);
  assert.equal(classifyChallenge({ text: 'Enter the code from your authenticator app' }).tier, 2);
  // Bare captcha/verification wording is decoration: it needs a visible interactive widget.
  assert.equal(classifyChallenge({ text: 'We sent a 6-digit verification code to your phone' }).tier, 0);
  assert.equal(classifyChallenge({ text: 'This guide explains how sites ask you to verify you are human' }).tier, 0);
  assert.equal(classifyChallenge({ text: 'Our help centre answers common CAPTCHA questions' }).tier, 0);
  assert.equal(classifyChallenge({ text: '请输入验证码' }).tier, 0);
  assert.equal(classifyChallenge({ text: 'We sent a 6-digit verification code to your phone',
    dom: { otp: true } }).tier, 2);
  assert.equal(classifyChallenge({ title: 'Verify you are human' }).tier, 2);
  assert.equal(classifyChallenge({ text: 'Verify your phone number to continue' }).tier, 2);

  const rate = classifyChallenge({ status: 429 });
  assert.equal(rate.tier, 1);
  assert.ok(rate.kinds.includes('rate_limit'));
  assert.equal(classifyChallenge({ text: '操作过于频繁，请稍后再试' }).tier, 1);

  assert.equal(classifyChallenge({ text: 'Your account has been locked' }).tier, 3);
  assert.equal(classifyChallenge({ text: 'Access is blocked from your network' }).tier, 3);
  assert.equal(classifyChallenge({ text: '当前 IP 已被限制' }).tier, 3);
  assert.equal(classifyChallenge({ text: 'Unavailable for legal reasons' }).tier, 3);
  assert.equal(classifyChallenge({ status: 451 }).tier, 3);
  assert.equal(classifyChallenge({ status: 403 }).tier, 0);

  // An unknown challenge page is treated as tier 2: hand off, but stay reversible.
  assert.deepEqual(classifyChallenge({ elements: ['div#challenge'], unrecognized: true }),
    { tier: 2, kinds: ['challenge'], confidence: 'low' });
  // Three identical unrecognized pages in a row escalate to tier 2.
  assert.deepEqual(classifyChallenge({ repeats: 3 }), { tier: 2, kinds: ['repeated'], confidence: 'low' });
  assert.equal(classifyChallenge({ repeats: 2 }).tier, 0);
  // A visible kind wins over the repeat counter, and confidence follows the signal strength.
  assert.deepEqual(classifyChallenge({ repeats: 3, dom: { captcha: true } }),
    { tier: 2, kinds: ['captcha'], confidence: 'high' });
  assert.equal(classifyChallenge({ elements: ['div'], unrecognized: true }).confidence, 'low');
  assert.equal(classifyChallenge({ text: 'please verify you are human' }).confidence, 'high');
  assert.equal(classifyChallenge({ text: 'please verify you are human' }).tier, 0);
});

test('handoff tokens round-trip and reject tampering, expiry and foreign keys', () => {
  let current = 1_000_000;
  const tokens = createHandoffTokens({ now: () => current });
  const payload = {
    sessionId: 'session-1', tabId: 7, origin: 'https://www.xiaohongshu.com', snapshotId: 'snap-1'
  };
  const minted = tokens.mint(payload);
  assert.equal(minted.expiresAt, new Date(current + handoffTokenTtlMs).toISOString());
  assert.equal(minted.token.split('.').length, 2);
  assert.deepEqual(Object.keys(minted.payload).sort(),
    ['exp', 'iat', 'origin', 'sessionId', 'snapshotId', 'tabId', 'v']);
  assert.deepEqual(tokens.verify(minted.token, current + 1),
    { ok: true, payload: minted.payload });

  const [body, signature] = minted.token.split('.');
  const encoding = 'base64' + 'url';
  const tampered = Buffer.from(JSON.stringify({ ...minted.payload, tabId: 8 })).toString(encoding);
  assert.deepEqual(tokens.verify(`${tampered}.${signature}`, current + 1),
    { ok: false, reason: 'session_mismatch' });
  assert.deepEqual(tokens.verify(`${body}.${signature.slice(0, -2)}aa`, current + 1),
    { ok: false, reason: 'session_mismatch' });
  assert.deepEqual(tokens.verify('garbage', current + 1), { ok: false, reason: 'session_mismatch' });
  assert.deepEqual(tokens.verify(minted.token, Date.parse(minted.expiresAt)), { ok: false, reason: 'expired' });
  const other = createHandoffTokens({ now: () => current });
  assert.deepEqual(other.verify(minted.token, current + 1), { ok: false, reason: 'session_mismatch' });
});

function memoryArchive() {
  const sessions = new Map();
  return {
    get(id) { return sessions.get(id); },
    all() { return [...sessions.values()]; },
    save(session) { sessions.set(session.id, session); },
    log(session, action, outcome = 'ok') {
      session.logs.push({ at: 1, action, outcome });
      this.save(session);
    },
    prune() {}
  };
}
function fakeBridge({ beforeCall = null } = {}) {
  const calls = [], nextFailures = new Map();
  return {
    ws: {},
    calls,
    failNext(action, error) { nextFailures.set(action, error); },
    async call(session, action, args = {}) {
      await beforeCall?.(session, action, args);
      calls.push({ session, action, args });
      if (nextFailures.has(action)) {
        const error = nextFailures.get(action);
        nextFailures.delete(action);
        throw error;
      }
      if (action === 'open') return { mode: 'agent', windowId: 1, tabId: 7 };
      if (action === 'close') return { mode: 'closed' };
      if (action === 'handoff') return { mode: 'human', tabId: 7 };
      if (action === 'resume') return { mode: 'agent', tabId: 7 };
      if (action === 'snapshot') return { nodes: [] };
      return { ok: true };
    }
  };
}
const challengeError = (details = {}) => Object.assign(
  new Error('Challenge page detected; the tab has been handed off to the human'),
  { code: 'CHALLENGE', status: 409, details: { tier: 2, kinds: ['captcha'], ...details } }
);
function fixture(context, options = {}) {
  const archive = memoryArchive(), bridge = fakeBridge(options);
  let current = 1_000_000;
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-challenge-'));
  const safety = createSafety({ stateDir, now: () => current });
  const workspace = createWorkspace({
    archive, bridge, safety,
    policy: lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '3' }),
    now: () => current
  });
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return {
    archive, bridge, workspace, safety, stateDir,
    now: () => current,
    advance: milliseconds => { current += milliseconds; }
  };
}

test('a tier-1 rate limit keeps the tab, allows one retry and then locks the session', async context => {
  const { workspace, bridge, now, advance } = fixture(context);
  const session = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());

  bridge.failNext('snapshot', challengeError({ tier: 1, kinds: ['rate_limit'] }));
  let first;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    first = error;
    return error.code === 'CHALLENGE';
  });
  assert.equal(first.details.tier, 1);
  assert.equal(first.details.retriesLeft, 1);
  assert.equal(first.details.cooldownUntil, new Date(now() + 15 * 60 * 1000).toISOString());
  assert.match(first.message, /one retry/);
  assert.ok(!bridge.calls.some(call => call.action === 'handoff'));
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'agent');

  bridge.failNext('snapshot', challengeError({ tier: 1, kinds: ['rate_limit'] }));
  let second;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    second = error;
    return true;
  });
  assert.equal(second.details.retriesLeft, 0);
  assert.match(second.message, /rate-limit cooldown until/);

  // The locked session refuses every action that could keep scraping.
  let locked;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    locked = error;
    return true;
  });
  assert.equal(locked.code, 'RATE_LIMITED');
  assert.equal(locked.status, 429);
  assert.deepEqual(locked.details, {
    tier: 1, cooldownUntil: second.details.cooldownUntil,
    remainingMs: 15 * 60 * 1000, retriesLeft: 0
  });

  advance(15 * 60 * 1000 + 1);
  const ok = await workspace.perform({ owner }, session.id, 'snapshot', {});
  assert.deepEqual(ok.nodes, []);
});

test('a tier-2 challenge hands off, exposes the restore token on handoff and restores the session', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const session = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());
  const snapshot = await workspace.perform({ owner }, session.id, 'snapshot', {});

  bridge.failNext('snapshot', challengeError({ origin: 'https://www.xiaohongshu.com' }));
  let failure;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    failure = error;
    return true;
  });
  assert.equal(failure.code, 'CHALLENGE');
  assert.equal(failure.details.tier, 2);
  assert.equal(failure.details.restoreAvailable, true);
  // The token never rides on details: that channel is redacted by key name.
  assert.equal(failure.details.restoreToken, undefined);
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'human');
  // A tier-2 challenge pauses this session only: no stop-all.
  assert.equal(safety.stopped(owner), false);

  const handed = await workspace.perform({ owner }, session.id, 'handoff', {});
  assert.equal(handed.mode, 'human');
  assert.match(handed.restoreToken, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(handed.restoreExpiresAt, new Date(now() + handoffTokenTtlMs).toISOString());

  const restored = await workspace.perform({ owner }, session.id, 'handoff_restore',
    { restoreToken: handed.restoreToken });
  assert.equal(restored.mode, 'agent');
  assert.equal(restored.requiresSnapshot, true);
  assert.equal(restored.snapshotId, snapshot.snapshotId);
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'agent');
  // The person handed back: the very next snapshot must work instead of STOPPED.
  assert.deepEqual((await workspace.perform({ owner }, session.id, 'snapshot', {})).nodes, []);
  const resumed = bridge.calls.find(call => call.action === 'resume');
  assert.deepEqual(resumed.args, { expectOrigin: 'https://www.xiaohongshu.com' });

  // The token is single-use: the successful restore dropped it.
  await assert.rejects(
    workspace.perform({ owner }, session.id, 'handoff_restore', { restoreToken: handed.restoreToken }),
    error => error.code === 'HANDOFF_STALE' && error.details.reason === 'session_mismatch'
  );
});

test('a tier-2 challenge mints the restore token when the extension hands off first', async context => {
  let armed = false;
  const { workspace, bridge, safety, now } = fixture(context, {
    beforeCall: (session, action) => {
      // The real extension's #handoffChallenge flips the tab to human before it returns the
      // CHALLENGE error, and its control event can reach the host first. Reproduce that order:
      // the host must still mint the token instead of skipping handoff on a human mode.
      if (!armed || action !== 'snapshot') return;
      armed = false;
      workspace.bridgeEvent({ type: 'event', session, mode: 'human' });
    }
  });
  const session = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());
  await workspace.perform({ owner }, session.id, 'snapshot', {});

  armed = true;
  bridge.failNext('snapshot', challengeError());
  let failure;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    failure = error;
    return true;
  });
  assert.equal(failure.code, 'CHALLENGE');
  assert.equal(failure.details.tier, 2);
  assert.equal(failure.details.restoreAvailable, true);
  assert.equal(failure.details.restoreToken, undefined);
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'human');
  assert.equal(safety.stopped(owner), false);

  // The explicit handoff re-reads the token the host minted during the race.
  const handed = await workspace.perform({ owner }, session.id, 'handoff', {});
  assert.equal(handed.mode, 'human');
  assert.match(handed.restoreToken, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(handed.restoreExpiresAt, new Date(now() + handoffTokenTtlMs).toISOString());

  const restored = await workspace.perform({ owner }, session.id, 'handoff_restore',
    { restoreToken: handed.restoreToken });
  assert.equal(restored.mode, 'agent');
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'agent');
  assert.deepEqual((await workspace.perform({ owner }, session.id, 'snapshot', {})).nodes, []);
});

test('a tier-2 challenge pauses only the challenged session and closes no sibling tab', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const first = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: 'first', new_round: true
  }, now());
  const second = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: 'second'
  }, now());
  bridge.failNext('snapshot', challengeError());
  await assert.rejects(workspace.perform({ owner }, first.id, 'snapshot', {}),
    error => error.code === 'CHALLENGE' && error.details.tier === 2);

  assert.equal((await workspace.inspect({ owner }, first.id)).mode, 'human');
  assert.equal((await workspace.inspect({ owner }, second.id)).mode, 'agent');
  assert.equal(bridge.calls.filter(call => call.action === 'close').length, 0);
  assert.equal(safety.stopped(owner), false);

  const handed = await workspace.perform({ owner }, first.id, 'handoff', {});
  await workspace.perform({ owner }, first.id, 'handoff_restore', { restoreToken: handed.restoreToken });
  assert.deepEqual((await workspace.perform({ owner }, second.id, 'snapshot', {})).nodes, []);
});

test('restore failures report only a reason and keep the person in control', async context => {
  const { workspace, bridge, now, advance } = fixture(context);
  const session = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());

  const handoff = async () => (await workspace.perform({ owner }, session.id, 'handoff', {})).restoreToken;
  const expectStale = async (token, reason) => {
    let failure;
    await assert.rejects(workspace.perform({ owner }, session.id, 'handoff_restore', { restoreToken: token }),
      error => { failure = error; return true; });
    assert.equal(failure.code, 'HANDOFF_STALE');
    assert.equal(failure.status, 409);
    assert.deepEqual(failure.details, { reason });
    assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'human');
  };

  let token = await handoff();
  bridge.failNext('resume', Object.assign(new Error('No such managed tab'), { code: 'NO_SUCH_TAB' }));
  await expectStale(token, 'tab_closed');

  token = await handoff();
  bridge.failNext('resume', Object.assign(new Error('Tab left its session origin'), { code: 'ORIGIN_MISMATCH' }));
  await expectStale(token, 'origin_changed');

  token = await handoff();
  await expectStale('not-a-token', 'session_mismatch');

  token = await handoff();
  advance(handoffTokenTtlMs + 1);
  await expectStale(token, 'expired');
});

test('a tier-3 block hands off without a token and the session cannot be restored', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const session = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());

  bridge.failNext('snapshot', challengeError({ tier: 3, kinds: ['account_locked'] }));
  let failure;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    failure = error;
    return true;
  });
  assert.equal(failure.details.tier, 3);
  assert.equal(failure.details.restoreAvailable, undefined);
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'human');
  assert.equal(safety.stopped(owner), true);

  const handed = await workspace.perform({ owner }, session.id, 'handoff', {});
  assert.equal(handed.restoreToken, undefined);
  await assert.rejects(
    workspace.perform({ owner }, session.id, 'handoff_restore', { restoreToken: 'anything' }),
    error => error.code === 'HANDOFF_STALE' && error.details.reason === 'blocked'
  );
});

test('a legacy CHALLENGE without details is still a 409 handoff', async context => {
  const { workspace, bridge, safety, now } = fixture(context);
  const session = await workspace.open(owner, {
    url: 'https://www.xiaohongshu.com/explore', name: '首页', new_round: true
  }, now());
  bridge.failNext('snapshot', Object.assign(
    new Error('Challenge page detected; the tab has been handed off to the human'),
    { code: 'CHALLENGE', status: 409 }
  ));
  let failure;
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => {
    failure = error;
    return true;
  });
  assert.equal(failure.code, 'CHALLENGE');
  assert.equal(failure.details.reason, 'challenge');
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'human');
  assert.ok(bridge.calls.some(call => call.action === 'handoff'));
  // An old peer that sends no tier is treated as reversible: no stop-all.
  assert.equal(safety.stopped(owner), false);
  const handed = await workspace.perform({ owner }, session.id, 'handoff', {});
  await workspace.perform({ owner }, session.id, 'handoff_restore', { restoreToken: handed.restoreToken });
  assert.deepEqual((await workspace.perform({ owner }, session.id, 'snapshot', {})).nodes, []);
});

test('the stop-all allowlist lets a tier-2 handoff be taken back', async context => {
  const { safety } = fixture(context);
  safety.stop(owner, { reason: 'challenge' });
  assert.throws(() => safety.assertNotStopped(owner, 'snapshot'), error => error.code === 'STOPPED');
  safety.assertNotStopped(owner, 'handoff');
  safety.assertNotStopped(owner, 'handoff_restore');
  safety.assertNotStopped(owner, 'close');
});
