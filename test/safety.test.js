import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cooldownMs, createSafety, defaultProfile, hardMaxNavigationsPerMinute, hardMaxTabs, profiles
} from '../src/safety.js';
import { createRpc } from '../src/rpc.js';
import { toolList } from '../src/mcp.js';

const cli = fileURLToPath(new URL('../bin/tab-ferre.js', import.meta.url));

const owner = 'a'.repeat(32);
const other = 'b'.repeat(32);

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-safety-'));
  let current = 1_000_000;
  const safety = createSafety({ stateDir, now: () => current });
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
  const safety = createSafety({ stateDir, now: () => current, sleep: async () => { current += 5_000; } });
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
    stateDir, now: () => current,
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

test('a challenge writes a 24h cooldown, stops the workflow, and only confirm clears it', async () => {
  const { safety, stateDir, now, advance } = fixture();
  const info = safety.challenge({ owner, session: 'session-1', origin: 'https://www.xiaohongshu.com' });
  const until = Date.parse(info.cooldownUntil);
  assert.equal(info.stopped, true);
  assert.equal(until, now() + cooldownMs);
  assert.equal(info.persisted, true);

  const status = safety.status(owner);
  assert.equal(status.cooldownActive, true);
  assert.equal(status.stopped, true);
  assert.equal(status.cooldownUntil, new Date(until).toISOString());
  assert.equal(status.cooldownReason, 'challenge');
  assert.equal(status.cooldownRemainingMs, cooldownMs);
  assert.equal(status.navigationsLastMinute, 0);

  // High-risk navigation hits the cooldown first; any other navigation is stopped for this
  // workflow; another owner may still work on ordinary sites.
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://www.xiaohongshu.com' }),
    error => {
      assert.equal(error.code, 'COOLDOWN');
      assert.match(error.message, /safety clear --confirm/);
      assert.equal(error.details.reason, 'challenge');
      assert.equal(error.details.cooldownUntil, info.cooldownUntil);
      assert.ok(error.details.remainingMs > 0 && error.details.remainingMs <= cooldownMs);
      return true;
    }
  );
  await assert.rejects(
    safety.guardNavigation(owner, { origin: 'https://example.org' }),
    error => error.code === 'STOPPED'
  );
  await safety.guardNavigation(other, { origin: 'https://example.org' });

  const record = JSON.parse(readFileSync(join(stateDir, 'safety.json'), 'utf8'));
  assert.equal(record.version, 1);
  assert.equal(record.cooldownUntil, until);
  assert.equal(record.host, 'www.xiaohongshu.com');

  // A restarted host reads the same cooldown from disk.
  const restarted = createSafety({ stateDir, now });
  assert.equal(restarted.status(other).cooldownActive, true);
  await assert.rejects(
    restarted.guardNavigation(other, { origin: 'https://www.xiaohongshu.com' }),
    error => error.code === 'COOLDOWN'
  );

  // Clearing is a human decision: it needs confirm:true and never resets pacing.
  assert.throws(() => restarted.clear({}), error => error.code === 'INVALID_REQUEST');
  assert.throws(() => restarted.clear({ confirm: false }), error => error.code === 'INVALID_REQUEST');
  const cleared = restarted.clear({ confirm: true });
  assert.equal(cleared.cooldownActive, false);
  assert.equal(cleared.cooldownUntil, null);
  // The stop belongs to the workflow, not the cooldown: clearing on any host does not
  // resume the challenged owner.
  assert.equal(safety.stopped(owner), true);
  safety.resume(owner);
  await restarted.guardNavigation(other, { origin: 'https://www.xiaohongshu.com' });
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'safety.json'), 'utf8')).cooldownUntil, null);

  // The cooldown expires on its own after 24h.
  restarted.challenge({ owner: other, session: 'session-2', origin: 'https://www.xiaohongshu.com' });
  advance(cooldownMs + 1);
  assert.equal(restarted.status(other).cooldownActive, false);
  assert.equal(restarted.status(other).stopped, true);
  restarted.resume(other);
  await restarted.guardNavigation(other, { origin: 'https://www.xiaohongshu.com' });
});

test('clear removes only the cooldown; stop-all stays until the workflow resumes', async () => {
  const { safety } = fixture();
  safety.challenge({ owner, session: 'session-1', origin: 'https://www.xiaohongshu.com' });
  assert.equal(safety.stopped(owner), true);
  const cleared = safety.clear({ confirm: true });
  assert.equal(cleared.cooldownActive, false);
  assert.equal(cleared.cooldownReason, null);
  assert.equal(safety.stopped(owner), true);
  await assert.rejects(safety.guardNavigation(owner, { origin: 'https://example.org' }),
    error => error.code === 'STOPPED');
  safety.resume(owner);
  assert.equal(safety.stopped(owner), false);
  await safety.guardNavigation(owner, { origin: 'https://example.org' });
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
  assert.deepEqual(safetyTool.inputSchema.properties.action.enum, ['status', 'clear']);
  assert.equal(safetyTool.inputSchema.required.length, 0);
});

test('the rpc layer maps safety status and clear onto the workspace', async () => {
  const rpc = createRpc({
    workspace: {
      safetyStatus: actor => ({ statusFor: actor.owner }),
      safetyClear: (actor, args) => ({ cleared: args.confirm, owner: actor.owner })
    }
  });
  assert.deepEqual(await rpc({ action: 'safety', args: {}, owner: 'owner-1' }), { statusFor: 'owner-1' });
  assert.deepEqual(
    await rpc({ action: 'safety', args: { action: 'clear', confirm: true }, owner: 'owner-1' }),
    { cleared: true, owner: 'owner-1' }
  );
});

test('the CLI refuses to clear a cooldown without --confirm', () => {
  assert.throws(
    () => execFileSync(process.execPath, [cli, 'safety', 'clear'], { encoding: 'utf8', stdio: 'pipe' }),
    error => /safety clear requires --confirm/.test(String(error.stderr))
  );
  assert.throws(
    () => execFileSync(process.execPath, [cli, 'safety', 'reset'], { encoding: 'utf8', stdio: 'pipe' }),
    error => /Expected safety status\|clear/.test(String(error.stderr))
  );
});
