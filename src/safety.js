import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { home } from './config.js';
import { codes, fail } from './errors.js';
import { readJson, writeJson } from './files.js';
import { hostOf, isHighRisk } from '../extension/policy.js';

// Capability-layer safety (plan §3.5 / §6.2). Navigation counts are real page loads:
// open, a new-tab click, navigate and reload. read/snapshot/get are observation and never
// consume pacing. `safe` is the default; `fast` exists for the approved G benchmark only and
// cannot be selected without allowFast. Every limit below is a hard ceiling: profiles and
// callers may ask for less, never more.
export const profiles = Object.freeze({
  safe: Object.freeze({ name: 'safe', detailTabs: 3, totalTabs: 4, navigationsPerMinute: 6 }),
  balanced: Object.freeze({ name: 'balanced', detailTabs: 6, totalTabs: 7, navigationsPerMinute: 30 }),
  fast: Object.freeze({ name: 'fast', detailTabs: 9, totalTabs: 10, navigationsPerMinute: 84 })
});
export const defaultProfile = 'safe';
export const hardMaxTabs = 10;
export const hardMaxNavigationsPerMinute = 120;
export const cooldownMs = 24 * 60 * 60 * 1000;
export const stateFileName = 'safety.json';

const iso = milliseconds => milliseconds ? new Date(milliseconds).toISOString() : null;
const publicProfile = profile => ({
  detailTabs: profile.detailTabs,
  totalTabs: profile.totalTabs,
  navigationsPerMinute: profile.navigationsPerMinute
});

export function profileOf(name = defaultProfile, { allowFast = false } = {}) {
  const profile = profiles[name];
  if (!profile) throw fail(`Unknown safety profile "${name}"`, 400, codes.INVALID_REQUEST);
  if (name === 'fast' && !allowFast)
    throw fail('The fast profile requires allowFast:true and explicit human approval', 400, codes.INVALID_REQUEST);
  return profile;
}

// Host-wide safety state. The cooldown is persisted in ~/.tab-ferre/safety.json and can only
// be removed through `safety clear --confirm` (a human decision). Stop-all is in memory: it
// belongs to the challenged workflow and ends with that round, while the cooldown outlives it.
export function createSafety({ stateDir = home, now = () => Date.now(), sleep = delay } = {}) {
  const statePath = join(stateDir, stateFileName);
  const record = readJson(statePath, null);
  let cooldownUntil = Number.isFinite(record?.cooldownUntil) ? record.cooldownUntil : 0;
  let cooldownReason = cooldownUntil > now() ? (typeof record?.reason === 'string' ? record.reason : 'challenge') : '';
  let lastPersistError = null;
  const stops = new Map();
  const selected = new Map();
  const buckets = new Map();
  // Sliding 60s window of real navigations. Each entry carries its own id and owner so a
  // refund can remove exactly the charge it was given, never whichever slot happens to be
  // newest, and cannot touch another owner's charge.
  let navigations = [];
  let navigationSeq = 0;

  const cooldownActive = () => cooldownUntil > now();
  const prune = () => {
    const cutoff = now() - 60_000;
    if (navigations.length && navigations[0].at <= cutoff)
      navigations = navigations.filter(item => item.at > cutoff);
  };
  const persist = value => {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeJson(statePath, { version: 1, ...value });
      lastPersistError = null;
      return true;
    } catch (error) {
      lastPersistError = error.message;
      return false;
    }
  };
  const cooldownFailure = () => {
    const error = fail(
      `Safety cooldown is active until ${iso(cooldownUntil)} after a challenge; a human must run tab-ferre safety clear --confirm`,
      429, codes.COOLDOWN
    );
    // Structured fields survive the host socket so the agent can report the reason and the
    // remaining time without parsing the message.
    error.details = {
      reason: cooldownReason || 'challenge',
      cooldownUntil: iso(cooldownUntil),
      remainingMs: Math.max(0, cooldownUntil - now())
    };
    return error;
  };
  const stoppedFailure = () => fail(
    'Safety stop-all is active after a challenge; close or hand off tabs, then end the round',
    409, codes.STOPPED
  );
  const humanizeFailure = () => fail(
    'humanize:false is not allowed on high-risk sites; the humanized input path cannot be disabled',
    400, codes.INVALID_REQUEST
  );

  function status(owner = '') {
    prune();
    return {
      ok: true,
      profile: selected.get(owner) || defaultProfile,
      profiles: Object.fromEntries(Object.entries(profiles).map(([name, profile]) => [name, publicProfile(profile)])),
      defaultProfile,
      hardMaxTabs,
      hardMaxNavigationsPerMinute,
      cooldownUntil: iso(cooldownUntil),
      cooldownActive: cooldownActive(),
      cooldownReason: cooldownActive() ? cooldownReason || 'challenge' : null,
      cooldownRemainingMs: cooldownActive() ? Math.max(0, cooldownUntil - now()) : 0,
      stopped: owner ? stops.has(owner) : false,
      navigationsLastMinute: navigations.length,
      ...(lastPersistError ? { persistError: lastPersistError } : {})
    };
  }

  // Pre-flight for a batch/workflow. Callers pass the total tabs they intend to hold; the
  // tighter of the hard cap and the profile's total-tab budget wins. A stop-all or cooldown
  // refuses the whole batch instead of opening half of it.
  function guardBatch({ owner, origin, profile, tabs = 0, humanize, allowFast = false } = {}) {
    // A profile selected earlier through selectProfile already passed its approval check;
    // only an explicit profile argument on this call must carry allowFast itself.
    const chosen = profile === undefined
      ? profiles[selected.get(owner)] || profiles[defaultProfile]
      : profileOf(profile, { allowFast });
    if (cooldownActive()) throw cooldownFailure();
    if (owner && stops.has(owner)) throw stoppedFailure();
    if (humanize === false && isHighRisk(origin)) throw humanizeFailure();
    const limit = Math.min(hardMaxTabs, chosen.totalTabs);
    if (!Number.isInteger(tabs) || tabs < 0) throw fail('Invalid tab count', 400, codes.INVALID_REQUEST);
    if (tabs > limit)
      throw fail(`The ${chosen.name} profile allows at most ${limit} tabs per batch`, 409, codes.QUOTA_EXCEEDED);
    return {
      profile: chosen.name,
      maxTabs: limit,
      maxDetailTabs: Math.min(chosen.detailTabs, limit),
      navigationsPerMinute: chosen.navigationsPerMinute
    };
  }

  function assertNotStopped(owner, action) {
    // A handed-off tab can still be taken back with its restore token; closing and handing
    // off also stay available so the agent can finish cleanly.
    if (!stops.has(owner) || ['handoff', 'handoff_restore', 'close'].includes(action)) return;
    throw stoppedFailure();
  }

  function assertHumanized(origin, humanize) {
    if (humanize === false && isHighRisk(origin)) throw humanizeFailure();
  }

  // Refill a bucket to `now`, switching profile without resetting the bank. Called only from
  // synchronous sections, so a refill and the following consume cannot interleave.
  function refillBucket(owner, chosen) {
    let bucket = buckets.get(owner);
    if (!bucket) {
      bucket = { profile: chosen.name, tokens: chosen.totalTabs, at: now() };
      buckets.set(owner, bucket);
      return bucket;
    }
    const previous = profiles[bucket.profile] || chosen;
    const elapsed = Math.max(0, now() - bucket.at);
    bucket.tokens = Math.min(previous.totalTabs, bucket.tokens + elapsed * previous.navigationsPerMinute / 60_000);
    bucket.at = now();
    bucket.profile = chosen.name;
    bucket.tokens = Math.min(bucket.tokens, chosen.totalTabs);
    return bucket;
  }

  // Reserve one navigation from the owner's token bucket. Burst capacity is the profile's
  // total tab budget; the bucket refills at navigationsPerMinute. `waitMs` lets a batch wait
  // for the next token instead of failing; the interactive paths pass 0 and get RATE_LIMITED.
  // `count: 0` is a gate only (read_many): stop/cooldown/humanize/tabs are checked but no
  // token or window slot is consumed. `cooldownAll: true` applies the persisted cooldown to
  // every origin, which open_many needs: plan §3.5 rejects all batches while it is active,
  // not just high-risk ones. The 120/minute sliding window is host-wide so parallel owners
  // cannot multiply the rate.
  //
  // A successful charge returns a `chargeId`; refundNavigation(owner, chargeId) removes that
  // exact window entry (and its token) if the navigation turns out not to happen.
  //
  // The refill, window check, token consume and timestamp push all happen in one synchronous
  // section. A waiter that wakes up re-enters that section and only takes a token if it is
  // actually there, so concurrent waiters can neither overdraw the bucket nor slip past the
  // 120/minute window.
  async function guardNavigation(owner, {
    origin, tabs = null, profile, humanize, allowFast = false, waitMs = 0, count = 1,
    cooldownAll = false, signal = null
  } = {}) {
    const aborted = () => signal?.aborted === true;
    const abortFailure = () => fail('Workflow wait cancelled or out of budget', 409, codes.STOPPED);
    if (aborted()) throw abortFailure();
    const chosen = profile === undefined
      ? profiles[selected.get(owner)] || profiles[defaultProfile]
      : profileOf(profile, { allowFast });
    const cooldownGate = () => {
      if (cooldownActive() && (cooldownAll || isHighRisk(origin))) throw cooldownFailure();
    };
    cooldownGate();
    if (stops.has(owner)) throw stoppedFailure();
    assertHumanized(origin, humanize);
    if (!Number.isInteger(count) || count < 0 || count > 1)
      throw fail('Invalid navigation count', 400, codes.INVALID_REQUEST);
    // A plain open/navigate is not a batch: without an explicit profile it is bounded only by
    // the hard cap (10). Profile total-tab budgets bind batches (open_many); C5 workflow will
    // apply them per workflow.
    const limit = profile === undefined ? hardMaxTabs : Math.min(hardMaxTabs, chosen.totalTabs);
    if (tabs !== null && (!Number.isInteger(tabs) || tabs < 0))
      throw fail('Invalid tab count', 400, codes.INVALID_REQUEST);
    if (tabs !== null && tabs > limit)
      throw fail(`The ${chosen.name} profile allows at most ${limit} active tabs`, 409, codes.QUOTA_EXCEEDED);
    if (count === 0) {
      prune();
      return { profile: chosen.name, waitedMs: 0, navigationsLastMinute: navigations.length, tabs, count };
    }
    const perMillisecond = chosen.navigationsPerMinute / 60_000;
    const deadline = now() + waitMs;
    let waitedMs = 0;
    for (;;) {
      // Synchronous reservation section. A long wait must not outlive a stop-all or a
      // cooldown that started while this caller was asleep.
      if (aborted()) throw abortFailure();
      cooldownGate();
      if (stops.has(owner)) throw stoppedFailure();
      prune();
      if (navigations.length >= hardMaxNavigationsPerMinute)
        throw fail(`Navigation hard limit of ${hardMaxNavigationsPerMinute}/minute exceeded`, 400, codes.INVALID_REQUEST);
      const bucket = refillBucket(owner, chosen);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        const charge = { at: now(), id: ++navigationSeq, owner };
        navigations.push(charge);
        return {
          profile: chosen.name,
          waitedMs,
          navigationsLastMinute: navigations.length,
          tabs,
          chargeId: charge.id
        };
      }
      const wait = Math.max(1, Math.ceil((1 - bucket.tokens) / perMillisecond));
      if (wait > deadline - now())
        throw fail(
          `Pacing profile ${chosen.name} allows ${chosen.navigationsPerMinute} navigations per minute; retry in ${wait} ms`,
          429, codes.RATE_LIMITED
        );
      const before = now();
      // The sleep is abortable so a workflow's budget/cancel and sibling halt do not have to
      // wait out a full pacing refill. The test harness ignores the signal but can advance its
      // virtual clock; either path re-checks every stop condition at the top of this loop.
      await sleep(wait, signal ? { signal } : undefined);
      waitedMs += Math.max(0, now() - before);
    }
  }

  // Return a navigation reserved by guardNavigation that did not actually happen (open_many
  // drops a claim when the quota moved or the guard failed). The entry is matched by its
  // chargeId and owner, never by position: the 60s window holds other navigations, and blind
  // removal of the newest slot could keep an older one alive and let the hard cap drift.
  // A repeated refund, a foreign owner or an already-pruned entry is a no-op, so a caller
  // cannot refund more than it charged.
  function refundNavigation(owner, chargeId) {
    const index = navigations.findIndex(item => item.id === chargeId && item.owner === owner);
    if (index === -1) return { refunded: false, navigationsLastMinute: navigations.length };
    navigations.splice(index, 1);
    const bucket = buckets.get(owner);
    if (bucket) {
      const chosen = profiles[bucket.profile] || profiles[defaultProfile];
      bucket.tokens = Math.min(chosen.totalTabs, bucket.tokens + 1);
    }
    return { refunded: true, navigationsLastMinute: navigations.length };
  }

  function selectProfile(owner, { profile = defaultProfile, allowFast = false } = {}) {
    const chosen = profileOf(profile, { allowFast });
    selected.set(owner, chosen.name);
    return publicProfile(chosen);
  }

  // Challenge handling is tiered. Only a tier-3 hard block stops the whole workflow and
  // writes the persistent 24h cooldown; a tier-2 handoff pauses just the challenged session
  // (the host keeps it in human mode), so it must not poison the owner or the cooldown. The
  // default stays the hard block for callers that do not pass a tier.
  function challenge({ owner, session, origin, reason = 'challenge', tier = 3 } = {}) {
    if (Number(tier) < 3) return { stopped: false, cooldownUntil: null, persisted: false, paused: true };
    const at = now();
    stops.set(owner, { at, host: hostOf(origin), session: session || '', reason });
    cooldownUntil = Math.max(cooldownUntil, at + cooldownMs);
    cooldownReason = reason;
    const persisted = persist({
      cooldownUntil, host: hostOf(origin), session: session || '', reason, at: iso(at)
    });
    return { stopped: true, cooldownUntil: iso(cooldownUntil), persisted };
  }

  // The workflow API uses stop/resume for non-challenge stop-all cases; a challenge also
  // writes the persistent cooldown.
  function stop(owner, { reason = 'stop-all', origin, session } = {}) {
    stops.set(owner, { at: now(), host: hostOf(origin), session: session || '', reason });
    return { stopped: true };
  }

  function resume(owner) {
    stops.delete(owner);
    return { stopped: false };
  }

  function clear({ confirm } = {}) {
    if (confirm !== true)
      throw fail('Clearing the safety cooldown requires --confirm (a human decision)', 400, codes.INVALID_REQUEST);
    cooldownUntil = 0;
    cooldownReason = '';
    // Only the cooldown is cleared. Stop-all belongs to the challenged workflow and ends
    // through endRound/release (or `resume`), never through the cooldown command. Pacing
    // buckets and the navigation window are also left untouched: clearing a cooldown must
    // not become a way to bypass the rate governor.
    persist({ cooldownUntil: null, clearedAt: iso(now()) });
    return status();
  }

  return {
    statePath,
    maxTabs: hardMaxTabs,
    maxNavigationsPerMinute: hardMaxNavigationsPerMinute,
    cooldownMs,
    profileOf,
    profiles,
    cooldownActive,
    status,
    guardBatch,
    guardNavigation,
    refundNavigation,
    assertNotStopped,
    assertHumanized,
    selectProfile,
    challenge,
    stop,
    resume,
    stopped: owner => stops.has(owner),
    clear
  };
}
