import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSafety, defaultProfile, hardMaxNavigationsPerMinute, hardMaxTabs, profiles
} from '../src/safety.js';
import { createRpc } from '../src/rpc.js';
import { toolList } from '../src/mcp.js';

const cli = fileURLToPath(new URL('../bin/tab-ferre.js', import.meta.url));

const owner = 'a'.repeat(32);
const other = 'b'.repeat(32);

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-safety-'));
  let current = 1_000_000;
  const safety = createSafety({ now: () => current });
  return {
    stateDir,
    safety,
    now: () => current,
    advance: milliseconds => { current += milliseconds; }
  };
}

test('profiles match the plan, default to safe, and fast needs explicit approval', () => {
  const { safety } = fixture();
  assert.equal(defaultProfile, 'safe');
  assert.deepEqual(profiles.safe, { name: 'safe', detailTabs: 3, totalTabs: 4, navigationsPerMinute: 6 });
  assert.deepEqual(profiles.balanced, { name: 'balanced', detailTabs: 6, totalTabs: 7, navigationsPerMinute: 30 });
  assert.deepEqual(profiles.fast, { name: 'fast', detailTabs: 9, totalTabs: 10, navigationsPerMinute: 84 });
  assert.equal(hardMaxTabs, 10);
  assert.equal(hardMaxNavigationsPerMinute, 120);
  assert.equal(safety.status(owner).profile, 'safe');
  assert.throws(() => safety.selectProfile(owner, { profile: 'fast' }), error => error.code === 'INVALID_REQUEST');
  assert.equal(safety.selectProfile(owner, { profile: 'fast', allowFast: true }).navigationsPerMinute, 84);
  assert.equal(safety.status(owner).profile, 'fast');
  assert.throws(() => safety.selectProfile(owner, { profile: 'turbo' }), error => error.code === 'INVALID_REQUEST');
});

test('the safe token bucket allows its burst, then rejects until it refills', async () => {
  const { safety, advance } = fixture();
  for (let index = 0; index < 4; index++)
    await safety.guardNavigation(owner, { origin: 'https://example.org' });
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://example.org' }),
    error => error.code === 'RATE_LIMITED' && /6 navigations per minute/.test(error.message)
  );
  advance(10_000);
  const allowed = await safety.guardNavigation(owner, { origin: 'https://example.org' });
  assert.equal(allowed.profile, 'safe');
  assert.equal(allowed.navigationsLastMinute, 5);
});

test('concurrent waiters cannot overdraw the bucket', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-safety-concurrent-'));
  let current = 1_000_000;
  // Every requested wait advances the virtual clock, so concurrent waiters interleave the
  // same way real timers would while the test stays deterministic and fast.
  const safety = createSafety({ now: () => current, sleep: async () => { current += 5_000; } });
  try {
    const origin = 'https://example.org';
    for (let index = 0; index < profiles.safe.totalTabs; index++)
      await safety.guardNavigation(owner, { origin });
    const started = current;
    const grants = [];
    await Promise.all(Array.from({ length: 12 }, () =>
      safety.guardNavigation(owner, { origin, waitMs: 300_000 }).then(result => {
        grants.push({ at: current, waitedMs: result.waitedMs });
        return result;
      })));
    assert.equal(grants.length, 12);
    // The bucket invariant at every grant: burst plus refill since the drain. The old
    // wait-then-push path granted all 12 at once and breaks this bound.
    for (const [index, grant] of [...grants].sort((left, right) => left.at - right.at).entries()) {
      const allowed = profiles.safe.totalTabs +
        profiles.safe.navigationsPerMinute * (grant.at - started) / 60_000;
      assert.ok(index + 1 <= allowed + 1e-9,
        `grant ${index + 1} at +${grant.at - started}ms exceeds the safe budget (${allowed})`);
    }
    assert.ok(grants.some(grant => grant.waitedMs > 0));
    assert.ok(safety.status(owner).navigationsLastMinute <= hardMaxNavigationsPerMinute);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a waiting navigation aborts when a challenge stops the workflow', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-safety-stopwait-'));
  let current = 1_000_000;
  let safety;
  safety = createSafety({
    now: () => current,
    sleep: async () => { current += 5_000; safety.stop(owner, { reason: 'challenge' }); }
  });
  try {
    for (let index = 0; index < profiles.safe.totalTabs; index++)
      await safety.guardNavigation(owner, { origin: 'https://example.org' });
    await assert.rejects(
      safety.guardNavigation(owner, { origin: 'https://example.org', waitMs: 60_000 }),
      error => error.code === 'STOPPED'
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('concurrent non-waiting requests cannot overdraw the last token', async () => {
  const { safety } = fixture();
  for (let index = 0; index < profiles.safe.totalTabs - 1; index++)
    await safety.guardNavigation(owner, { origin: 'https://example.org' });
  const results = await Promise.allSettled(Array.from({ length: 5 }, () =>
    safety.guardNavigation(owner, { origin: 'https://example.org' })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result =>
    result.status === 'rejected' && result.reason.code === 'RATE_LIMITED').length, 4);
});

test('the 120/minute hard cap is host-wide and rejects directly', async () => {
  const { safety } = fixture();
  for (let index = 0; index < 12; index++) {
    const who = `o${index}`.padEnd(20, 'x');
    for (let step = 0; step < 10; step++)
      await safety.guardNavigation(who, { origin: 'https://example.org', profile: 'fast', allowFast: true });
  }
  await assert.rejects(
    safety.guardNavigation(other, { origin: 'https://example.org', profile: 'fast', allowFast: true }),
    error => error.code === 'INVALID_REQUEST' && /hard limit of 120/.test(error.message)
  );
});

test('refundNavigation removes exactly the charged slot, idempotently and only for its owner', async () => {
  const { safety, advance } = fixture();
  const charge = await safety.guardNavigation(owner, {
    origin: 'https://example.org', profile: 'fast', allowFast: true
  });
  assert.equal(typeof charge.chargeId, 'number');
  assert.equal(safety.status().navigationsLastMinute, 1);

  // One second later the rest of the window fills with 119 real navigations, so the batch
  // charge is now the oldest entry, not the newest.
  advance(1_000);
  let made = 0;
  for (let index = 0; made < 119; index++) {
    const who = `w${index}`.padEnd(20, 'x');
    for (let step = 0; step < 10 && made < 119; step++, made++)
      await safety.guardNavigation(who, { origin: 'https://example.org', profile: 'fast', allowFast: true });
  }
  assert.equal(safety.status().navigationsLastMinute, 120);

  assert.deepEqual(safety.refundNavigation(owner, charge.chargeId), {
    refunded: true, navigationsLastMinute: 119
  });
  // Repeated refunds and another owner cannot return more than the one charge.
  assert.equal(safety.refundNavigation(owner, charge.chargeId).refunded, false);
  assert.equal(safety.refundNavigation(other, charge.chargeId).refunded, false);
  assert.equal(safety.status().navigationsLastMinute, 119);

  // At the 60s boundary the refunded t=0 slot is gone, but all 119 t=1s navigations are still
  // inside the window: exactly one more charge fits. A pop()-based refund would have removed a
  // t=1s entry and wrongly allowed two.
  advance(59_000);
  await safety.guardNavigation(other, { origin: 'https://example.org', profile: 'fast', allowFast: true });
  await assert.rejects(
    safety.guardNavigation('probe'.padEnd(20, 'x'), {
      origin: 'https://example.org', profile: 'fast', allowFast: true
    }),
    error => error.code === 'INVALID_REQUEST' && /hard limit of 120/.test(error.message)
  );
});

test('batch pre-flight applies the profile tab budget and the hard tab cap', () => {
  const { safety } = fixture();
  assert.equal(safety.guardBatch({ profile: 'safe', tabs: 4 }).maxTabs, 4);
  assert.throws(() => safety.guardBatch({ profile: 'safe', tabs: 5 }), error => error.code === 'QUOTA_EXCEEDED');
  assert.throws(() => safety.guardBatch({ profile: 'fast', tabs: 10 }), error => error.code === 'INVALID_REQUEST');
  const fast = safety.guardBatch({ profile: 'fast', allowFast: true, tabs: 10 });
  assert.deepEqual(fast, { profile: 'fast', maxTabs: 10, maxDetailTabs: 9, navigationsPerMinute: 84 });
  assert.throws(() => safety.guardBatch({ profile: 'fast', allowFast: true, tabs: 11 }),
    error => error.code === 'QUOTA_EXCEEDED');
  // A plain round is not a batch: it keeps the hard 10-tab cap but not the safe profile's
  // four-tab budget, so existing open semantics are preserved.
  return safety.guardNavigation(owner, { origin: 'https://example.org', tabs: 10 });
});

test('high-risk sites refuse humanize:false while other sites keep the fast path', async () => {
  const { safety } = fixture();
  assert.throws(() => safety.guardBatch({
    profile: 'safe', origin: 'https://www.xiaohongshu.com', tabs: 1, humanize: false
  }), error => error.code === 'INVALID_REQUEST' && /humanize:false/.test(error.message));
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://www.xiaohongshu.com', humanize: false }),
    error => error.code === 'INVALID_REQUEST'
  );
  await safety.guardNavigation(other, { origin: 'https://example.org', humanize: false });
  assert.throws(() => safety.assertHumanized('https://zhipin.com', false), error => error.code === 'INVALID_REQUEST');
  assert.doesNotThrow(() => safety.assertHumanized('https://example.org', false));
});

test('a challenge stops the owner until the round resumes, with nothing persisted', async () => {
  const { safety } = fixture();
  const info = safety.challenge({ owner, session: 'session-1', origin: 'https://www.xiaohongshu.com' });
  assert.deepEqual(info, { stopped: true });

  const status = safety.status(owner);
  assert.equal(status.stopped, true);
  assert.equal(status.navigationsLastMinute, 0);
  assert.equal('cooldownActive' in status, false);

  // The challenged owner is stopped on every origin; another owner is untouched, including
  // on the site where the challenge happened.
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://www.xiaohongshu.com' }),
    error => error.code === 'STOPPED'
  );
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://example.org' }),
    error => error.code === 'STOPPED'
  );
  await safety.guardNavigation(other, { origin: 'https://example.org' });
  await safety.guardNavigation(other, { origin: 'https://www.xiaohongshu.com' });

  // Ending the round lifts the stop; the next request starts clean.
  safety.resume(owner);
  assert.equal(safety.stopped(owner), false);
  await safety.guardNavigation(owner, { origin: 'https://www.xiaohongshu.com' });
});

test('stop-all can be driven directly by a workflow and resumed with the round', async () => {
  const { safety } = fixture();
  safety.stop(owner, { reason: 'workflow-budget' });
  assert.equal(safety.stopped(owner), true);
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://example.org' }),
    error => error.code === 'STOPPED'
  );
  assert.equal(safety.status(owner).stopped, true);
  safety.resume(owner);
  assert.equal(safety.status(owner).stopped, false);
  await safety.guardNavigation(owner, { origin: 'https://example.org' });
});

test('the safety tool is exposed to MCP clients in the full profile', () => {
  const full = toolList('full').map(tool => tool.name);
  assert.ok(full.includes('tab_ferre_safety'));
  assert.ok(!toolList('core').map(tool => tool.name).includes('tab_ferre_safety'));
  const safetyTool = toolList('full').find(tool => tool.name === 'tab_ferre_safety');
  assert.deepEqual(Object.keys(safetyTool.inputSchema.properties), []);
  assert.equal(safetyTool.inputSchema.required.length, 0);
});

test('the rpc layer maps safety status onto the workspace', async () => {
  const rpc = createRpc({
    workspace: { safetyStatus: actor => ({ statusFor: actor.owner }) }
  });
  assert.deepEqual(await rpc({ action: 'safety', args: {}, owner: 'owner-1' }), { statusFor: 'owner-1' });
});

test('the CLI accepts only safety status and no longer offers clear', () => {
  for (const args of [['safety', 'clear'], ['safety', 'reset']]) {
    assert.throws(
      () => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: 'pipe' }),
      error => /Expected safety status/.test(String(error.stderr))
    );
  }
});
