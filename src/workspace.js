import { createHash, randomUUID } from 'node:crypto';
import { rmdirSync } from 'node:fs';
import { basename } from 'node:path';
import { isHighRisk } from '../extension/policy.js';
import { automaticRetryLimit, inputs, keepLiveModes, newRoundSpec, normalizeKeepLiveMode, validate, validateAction, webUrl } from './actions.js';
import { codes, fail, undispatched, withAttempt } from './errors.js';
import { createHandoffTokens } from './handoff-token.js';
import {
  closeManyProperties, manyDefaultChars, manyDefaultPauseMs, manyLoadingRetries, manyLoadingRetryMs,
  manyMaxConcurrency, manyMaxTabs, manyMaxTotalChars, mapLimit, openManyProperties, rampWaves,
  readManyProperties, redactUrl, sameOriginReferrer
} from './many.js';
import { moveInto, resolveUploads, safeFilename, sessionDownloadDir } from './files.js';
import { redactError, redactSecretFill, redactText } from './redact.js';
import { auditLog, hashUsername } from './auth/audit.js';
import { createSafety } from './safety.js';

const summary = ({ id, origin, name, mode, created, roundId, roundName, roundEnded, closedReason, axAt }) =>
  ({ id, origin, name, mode, control: mode === 'human' ? 'human' : mode === 'agent' ? 'agent' : 'none',
    created, axAt: axAt || 0,
    roundId: roundId || '', round: roundName || '', roundEnded: Boolean(roundEnded),
    closedReason: closedReason || '' });
const roundText = value => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (/\p{Cc}/u.test(name)) throw fail('Invalid round name', 400, codes.INVALID_REQUEST);
  return name;
};
// A round name labels the Chrome group for the person, not the session. Empty values, the
// host itself and bare ASCII tokens ("example.com", "msg-12-12", "dalas") read as
// identifiers, so they fall back to a readable title. Real descriptions, including anything
// with spaces or non-ASCII text, are kept as written.
const identifierName = /^[\w.:@/-]+$/;
const roundLabel = (value, url) => {
  const name = roundText(value);
  return !name || name.toLowerCase() === url.host.toLowerCase() || identifierName.test(name)
    ? `浏览 ${url.host}` : name;
};
const roundKey = (owner, roundId) =>
  createHash('sha256').update(owner).update('\0').update(roundId).digest('base64url').slice(0, 22);
// A close can queue in the extension behind an in-flight open. Batch cleanup stays bounded so
// a challenge does not wait for that open; the abandoned command still runs in the extension.
const withDeadline = async (promise, milliseconds) => {
  let timer;
  const outcome = await Promise.race([
    promise.then(value => ({ value }), error => ({ error })),
    new Promise(resolve => {
      timer = setTimeout(() => resolve({ timedOut: true }), milliseconds);
      timer.unref?.();
    })
  ]);
  clearTimeout(timer);
  return outcome;
};
const compactNode = ({ ref, role, name, depth, frame }) => ({ ref, role, name, depth, frame });
// Every error string that leaves the host or lands in state.json goes redact-first, then cut to
// the protocol's 500-char ceiling (plan §3.5). Redacting after a cut could emit half a token.
const errorText = value => redactText(value ?? '').slice(0, 500);
// Public URL exits. The extension reports raw page URLs because its own logic needs them
// (history targets, a new-tab target and referrer, `wait url` matching, the next snapshot's
// document identity); the host redacts only the copy a client receives. `snapshot` must not
// mutate the object stored as `session.ax`: the stored snapshot keeps the raw URL, so
// `snapshot --since` still compares against the same page rather than turning into
// `sinceStale`. A new-tab click is redacted here only after perform has opened the child tab
// with the raw target and referrer.
const redactUrlField = (value, field = 'url') =>
  value && typeof value === 'object' && typeof value[field] === 'string'
    ? { ...value, [field]: redactUrl(value[field]) }
    : value;
// A result with more than one public URL field, such as a new-tab click's target and referrer.
const redactUrlFields = (value, fields) => {
  const copy = { ...value };
  for (const field of fields)
    if (typeof value[field] === 'string') copy[field] = redactUrl(value[field]);
  return copy;
};
const publicResult = (action, args, result) => {
  if (!result || typeof result !== 'object') return result;
  if (action === 'read' || action === 'snapshot' ||
    action === 'reload' || action === 'back' || action === 'forward') return redactUrlField(result);
  if (action === 'wait' && args?.condition === 'url') return redactUrlField(result);
  if (action === 'login_result') return redactUrlField(result);
  if ((action === 'frame' || action === 'frame_main') && result.frame)
    return { ...result, frame: redactUrlField(result.frame) };
  if (action === 'get' && args?.kind === 'url') return redactUrlField(result, 'value');
  if (action === 'click' && args?.new_tab) return redactUrlFields(result, ['newTabUrl', 'referrer']);
  // A dialog's `url` is a URL exit; its page-derived `message`/`defaultPrompt` are not. No
  // dialog (status with nothing open) stays exactly `{dialog: null}`.
  if (action === 'dialog' && result.dialog && typeof result.dialog === 'object')
    return { ...result, dialog: redactUrlField(result.dialog) };
  return result;
};
// A batch halt keeps every protocol field `redactError` produces: `code`/`hasSecret` as the
// producer set them, `details` in data-mode, and only the message redacted. Missing fields stay
// missing (§3.2.10), so callers can tell "no details" from "empty details".
const batchHalt = (reason, error, fallbackCode = codes.ACTION_FAILED) => ({
  reason, ...redactError(error, fallbackCode)
});
// The halt's protocol fields without the internal `reason` tag, ready to spread onto a result
// envelope. Only present fields are spread, so hasSecret/details are never invented.
const haltFields = halt => {
  const { reason, ...fields } = halt;
  return fields;
};
// Raw detail URLs for internal callers such as a workflow's openReadClose. The values live in
// a module-private WeakMap, so no property walk, symbol registry, JSON or structured clone can
// reach them; only rawHrefsOf() can. The host strips the extension's rawHrefs before any
// client, archive or log sees the result.
const rawStore = new WeakMap();
// A module-private symbol cannot be forged from outside this module, so a client cannot ask for
// raw tokens by guessing a global registry key.
export const internalRaw = Symbol('tab-ferre.internalRaw');
export function rawHrefsOf(result) {
  return result && typeof result === 'object' ? rawStore.get(result) : undefined;
}
// Return an array aligned with result.rows (null where a row had no raw values), so callers
// index by row position exactly as they do for the public rows.
function takeRawHrefs(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.rows)) return undefined;
  let found = false;
  const raws = result.rows.map(row => {
    const raw = row && typeof row === 'object' ? row.rawHrefs : undefined;
    if (row && typeof row === 'object') delete row.rawHrefs;
    if (!raw || typeof raw !== 'object') return null;
    found = true;
    return raw;
  });
  return found ? raws : undefined;
}
// Refs identify the same element across snapshots while its role and semantic name hold. A
// second snapshot can therefore report only what actually changed instead of repeating 600
// nodes into the agent's context.
function snapshotDelta(previous, current, snapshotId) {
  const index = nodes => {
    const map = new Map();
    for (const node of nodes || []) {
      // Text nodes do not carry refs; key them by position-ish identity so identical siblings
      // still compare as a multiset rather than collapsing into one entry.
      const key = node.ref || `~${node.frame}|${node.depth}|${node.role}|${node.name}`;
      const list = map.get(key) || [];
      list.push(node);
      map.set(key, list);
    }
    return map;
  };
  const before = index(previous.nodes), after = index(current.nodes);
  const added = [], removed = [], changed = [];
  for (const [key, nodes] of after) {
    const old = before.get(key) || [];
    for (const [index, node] of nodes.entries()) {
      if (index >= old.length) added.push(node);
      else if (JSON.stringify(old[index]) !== JSON.stringify(node)) changed.push(node);
    }
  }
  for (const [key, nodes] of before) {
    const next = after.get(key) || [];
    for (let index = next.length; index < nodes.length; index++) removed.push(compactNode(nodes[index]));
  }
  return {
    snapshotId, document: current.document, title: current.title, url: current.url,
    frame: current.frame, selectedFrame: current.selectedFrame,
    delta: true, added, removed, changed, truncated: Boolean(current.truncated),
    ...(current.linksTruncated && { linksTruncated: true })
  };
}

// Owns rounds, sessions, leases, quotas and control transitions. The socket/native layer only
// maps requests onto this interface; tests can drive it with a fake bridge and session store.
export function createWorkspace({
  archive, bridge, policy, now = () => Date.now(), home = null,
  sleep = delay => new Promise(resolve => setTimeout(resolve, delay)),
  safety = createSafety({ now }), auth = null
}) {
  const busy = new Set(), ending = new Set(), leases = new Map();
  // One-time fill tokens live only in this process: the extension enforces single use and the
  // 30s TTL, while the host keeps the binding so a token can never outlive the grant it came
  // from or be reused after a failed call. Entries are removed in a finally block.
  const fillTokens = new Map(), fillTokenTtlMs = 30_000;
  // High-risk targets (pay, delete, publish, submit) never dispatch on the first click:
  // the host answers confirmation_required with a one-time token bound to this session,
  // action, ref and target name. Tokens live only in host memory for 90s and are consumed
  // on the confirming call. Only click-like actions carry the gate; the token rides on the
  // result because error details are redacted before they reach a client.
  const confirmTokens = new Map(), confirmTtlMs = 90_000;
  const confirmActions = new Set(['click', 'tap', 'dblclick']);
  const confirmRoles = new Set(['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'checkbox', 'radio', 'switch', 'option']);
  const highRiskTarget = /支付|付款|提交订单|下单|购买|结算|删除|注销|清空|发布|提交|转账|提现|充值|退订|解绑|\b(?:pay|payment|checkout|purchase|buy|delete|publish|submit|transfer|withdraw|deposit|unsubscribe|top up|cancel account|close account)\b|\bplace order\b/i;
  const highRiskName = value => {
    const name = String(value || '').normalize('NFKC').trim();
    // Split camelCase, snake_case and hyphens so DeleteAccount and delete_account are
    // recognized together with "Delete account" and "delete-account".
    const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
    return name && highRiskTarget.test(words) ? name : null;
  };
  const dropConfirmTokens = sessionId => {
    for (const [token, entry] of confirmTokens)
      if (entry.sessionId === sessionId) confirmTokens.delete(token);
  };
  function confirmationGate(session, action, args) {
    const findClick = action === 'find' && args?.action === 'click';
    if (!confirmActions.has(action) && !findClick) return null;
    const { confirmToken, ...rest } = args || {};
    let target = null, role = null, bind = '';
    if (findClick) {
      target = highRiskName(rest.name) || highRiskName(rest.value);
      if (!target) return { args: rest };
      role = rest.by === 'role' ? rest.value : null;
      bind = `find|${rest.by}|${rest.value}|${rest.name || ''}`;
    } else {
      const node = session.ax?.nodes?.find(item => item.ref === rest.ref);
      if (!node || !confirmRoles.has(node.role)) return { args: rest };
      target = highRiskName(node.name);
      if (!target) return { args: rest };
      role = node.role;
      bind = `${action}|${rest.ref}`;
    }
    const at = now();
    for (const [token, entry] of confirmTokens)
      if (entry.expiresAt <= at) confirmTokens.delete(token);
    const pending = confirmToken ? confirmTokens.get(confirmToken) : null;
    if (pending && pending.sessionId === session.id && pending.owner === session.owner &&
        pending.bind === bind && pending.target === target) {
      confirmTokens.delete(confirmToken);
      return { args: rest };
    }
    const token = randomUUID();
    confirmTokens.set(token, {
      sessionId: session.id, owner: session.owner, bind, target, expiresAt: at + confirmTtlMs
    });
    return {
      result: {
        status: 'confirmation_required', code: codes.NEEDS_CONFIRMATION, action,
        ...(rest.ref ? { ref: rest.ref } : {}), ...(role ? { role } : {}),
        target, reason: 'high-risk', confirmationToken: token, expiresInMs: confirmTtlMs
      }
    };
  }
  // Restore tokens are minted at handoff and redeemed once by handoff_restore. The signing key
  // is process-random, so a restart invalidates every outstanding token; the map keeps the
  // single-use binding to the tab and snapshot that was handed over.
  const handoffTokens = createHandoffTokens({ now });
  const restoreTokens = new Map();
  const rateLimitCooldownMs = 15 * 60 * 1000;
  const iso = value => (value ? new Date(value).toISOString() : null);
  function issueRestore(session, tabId) {
    if (session.restoreBlocked || !Number.isInteger(tabId)) return null;
    const issued = handoffTokens.mint({
      sessionId: session.id, tabId, origin: session.origin,
      snapshotId: session.ax?.snapshotId || null
    });
    restoreTokens.set(session.id, {
      token: issued.token, verify: handoffTokens.verify, tabId, expiresAt: issued.expiresAt,
      snapshotId: issued.payload.snapshotId
    });
    return { restoreToken: issued.token, restoreExpiresAt: issued.expiresAt };
  }
  // The token only travels on results: error details pass through redactDeep, which blanks any
  // token-shaped field. A caller that already handed the tab off re-reads it here.
  function existingRestore(session) {
    const entry = restoreTokens.get(session.id);
    if (!entry || entry.expiresAt <= now()) return null;
    return { restoreToken: entry.token, restoreExpiresAt: entry.expiresAt };
  }
  const dropRestore = id => restoreTokens.delete(id);
  // A stale token says only why it is unusable; the tab id, snapshot and signature never leave
  // the host, so a caller cannot learn whether a guessed token was close.
  function staleHandoff(reason) {
    const error = fail('Restore token is no longer valid; the person must hand the tab back from the page dock',
      409, codes.HANDOFF_STALE);
    error.details = { reason };
    return error;
  }
  async function restoreHandoff(session, args) {
    // A tier-3 hard block never mints a token, and any token that predates it stays dead: the
    // session is not recoverable while the block holds. Report it explicitly instead
    // of letting the token check fall back to a generic `session_mismatch`.
    if (session.restoreBlocked || safety.stopped(session.owner)) throw staleHandoff('blocked');
    if (session.mode !== 'human') throw staleHandoff('session_mismatch');
    const issued = restoreTokens.get(session.id);
    if (!issued) throw staleHandoff('session_mismatch');
    const checked = issued.verify(args.restoreToken);
    if (!checked.ok) throw staleHandoff(checked.reason);
    const payload = checked.payload;
    if (payload.sessionId !== session.id || payload.tabId !== issued.tabId)
      throw staleHandoff('session_mismatch');
    if (payload.origin !== session.origin) throw staleHandoff('origin_changed');
    try {
      await bridge.call(session.id, 'resume', { expectOrigin: payload.origin });
    } catch (error) {
      const reason = error?.code === codes.NO_SUCH_TAB ? 'tab_closed'
        : error?.code === codes.ORIGIN_MISMATCH ? 'origin_changed'
          : error?.code === codes.HANDOFF_STALE ? error.details?.reason || 'session_mismatch'
            : 'session_mismatch';
      throw staleHandoff(reason);
    }
    dropRestore(session.id);
    session.mode = 'agent';
    return {
      mode: 'agent', tabId: payload.tabId, requiresSnapshot: true,
      ...(payload.snapshotId ? { snapshotId: payload.snapshotId } : {})
    };
  }
  const audit = auth?.auditPath ? auditLog({ path: auth.auditPath, now }) : null;
  const recordAudit = entry => {
    // A vault permission problem must not turn a completed fill into a failed one; the audit
    // write is best-effort and never carries a secret or page content.
    try { audit?.record(entry); } catch {}
  };
  let reaping = false;
  // Host-wide open_many budget. Active tabs of every owner count toward it, and
  // `batchReserved` holds slots a batch has claimed but not yet backed with a session, so
  // concurrent batches cannot both spend the same free slot. `ownerReserved` mirrors that
  // bookkeeping per workflow so the selected profile's total tab budget also binds
  // concurrent and consecutive batches of the same owner.
  let batchReserved = 0;
  const ownerReserved = new Map();
  // The last raw close error per session. Only `closeSession` writes it; the persisted
  // autoCloseError string cannot carry the producer's code/hasSecret/details, so cleanup
  // reads the original object here and hands it to redactError. Module-private: nothing
  // serializes it and it is dropped as soon as a close succeeds. Bounded so a long-lived host
  // that accumulates failed closes cannot grow the map without limit.
  const closeErrors = new Map();
  const closeErrorsMax = 64;
  const rememberCloseError = (id, error) => {
    closeErrors.delete(id);
    closeErrors.set(id, error);
    while (closeErrors.size > closeErrorsMax) closeErrors.delete(closeErrors.keys().next().value);
  };

  const sessions = () => archive.all();
  const active = () => sessions().filter(item => item.mode !== 'closed');
  const status = () => ({
    extension: Boolean(bridge.ws),
    extensionVersion: bridge.info?.version || null,
    extensionProtocol: bridge.info?.protocol || null,
    extensionError: bridge.error || null,
    activeSessions: active().length,
    busySessions: busy.size,
    endingRounds: ending.size
  });

  async function closeSession(session, reason) {
    if (!['agent', 'opening'].includes(session.mode) || busy.has(session.id)) return false;
    if (!bridge.ws) return false;
    // Drop any error from an earlier attempt before this one can fail: a caller that asks why
    // the close failed must get this attempt's producer error, never a stale one.
    closeErrors.delete(session.id);
    busy.add(session.id);
    try {
      await bridge.call(session.id, 'close');
      session.mode = 'closed';
      session.closedReason = reason;
      session.lastUsed = now();
      session.leaseExpired = false;
      session.autoCloseError = undefined;
      closeErrors.delete(session.id);
      archive.log(session, 'auto-close', reason);
      archive.prune();
      removeEmptyDownloadDir(session.id);
      return true;
    } catch (error) {
      // Redact before the message reaches state.json or the failures list; the comparison uses
      // the redacted form so a repeated identical failure still logs only once. The raw error
      // is kept aside so cleanup can still report the producer's code/hasSecret/details.
      const message = errorText(error.message);
      rememberCloseError(session.id, error);
      if (session.autoCloseError !== message) archive.log(session, 'auto-close', 'failed');
      session.autoCloseError = message;
      return false;
    } finally {
      dropConfirmTokens(session.id);
      busy.delete(session.id);
    }
  }
  function liveRounds(owner) {
    const rounds = new Map();
    for (const item of archive.all()) {
      if (!item.roundId || item.roundEnded || item.mode === 'closed' || ending.has(item.roundId)) continue;
      if (owner && item.owner !== owner) continue;
      let round = rounds.get(item.roundId);
      if (!round) {
        round = {
          id: item.roundId, owner: item.owner, name: item.roundName || '',
          created: item.created, lastUsed: item.lastUsed || item.created, windowId: undefined, windowAt: -1, members: []
        };
        rounds.set(item.roundId, round);
      }
      round.members.push(item);
      round.created = Math.min(round.created, item.created);
      round.lastUsed = Math.max(round.lastUsed, item.lastUsed || item.created);
      if (Number.isInteger(item.roundWindowId) && item.created >= round.windowAt) {
        round.windowId = item.roundWindowId;
        round.windowAt = item.created;
      }
    }
    return [...rounds.values()].sort((left, right) => right.created - left.created);
  }
  const activeRound = owner => liveRounds(owner)[0] || null;
  // Ending a round closes its agent tabs and ungroups tabs the human has taken over, so the
  // Chrome group disappears without closing pages the user is reading.
  async function closeRound(roundId, reason) {
    if (ending.has(roundId)) return { closed: 0, kept: 0, failed: 0 };
    ending.add(roundId);
    try {
      const members = archive.all().filter(item => item.roundId === roundId && !item.roundEnded);
      const result = { closed: 0, kept: 0, failed: 0 };
      const failures = [], retry = [];
      for (const session of members) {
        if (session.mode === 'closed') {
          session.roundEnded = true;
          session.roundEndedAt = now();
          archive.save(session);
          continue;
        }
        if (busy.has(session.id)) {
          result.failed++;
          failures.push({ session: session.id, error: 'session busy' });
          continue;
        }
        if (session.mode === 'human') {
          try {
            if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
            await bridge.call(session.id, 'ungroup');
            session.roundEnded = true;
            session.roundEndedAt = now();
            archive.log(session, 'round-end', reason);
            result.kept++;
          } catch (error) {
            const message = errorText(error.message);
            if (session.roundEndError !== message) archive.log(session, 'round-end', 'failed');
            session.roundEndError = message;
            result.failed++;
            failures.push({ session: session.id, error: message });
          }
          continue;
        }
        const closed = await closeSession(session, reason);
        if (closed) {
          session.roundEnded = true;
          session.roundEndedAt = now();
          archive.save(session);
          result.closed++;
        } else retry.push(session);
      }
      // One bounded retry per failed agent tab; the failures list makes residual tabs
      // actionable by session id instead of just a count.
      for (const session of retry) {
        const closed = await closeSession(session, `${reason}-retry`);
        if (closed) {
          session.roundEnded = true;
          session.roundEndedAt = now();
          archive.save(session);
          result.closed++;
        } else {
          result.failed++;
          failures.push({
            session: session.id,
            error: errorText(session.autoCloseError || 'close failed')
          });
        }
      }
      if (failures.length) result.failures = failures;
      if (result.closed || result.kept) archive.prune();
      return result;
    } finally {
      ending.delete(roundId);
    }
  }
  async function endOwned(owner, reason) {
    let closed = 0, kept = 0, failed = 0;
    for (const round of liveRounds(owner)) {
      const result = await closeRound(round.id, reason);
      closed += result.closed;
      kept += result.kept;
      failed += result.failed;
    }
    const leftovers = sessions().filter(item =>
      item.owner === owner && ['agent', 'opening'].includes(item.mode));
    const results = await Promise.all(leftovers.map(async item => ({
      item, closed: await closeSession(item, reason)
    })));
    for (const { item, closed: done } of results) {
      if (done) closed++;
      else { failed++; item.leaseExpired = true; archive.save(item); }
    }
    for (const item of archive.all()) {
      if (item.owner !== owner || item.mode !== 'human') continue;
      item.leased = false;
      item.roundEnded = true;
      if (!item.roundEndedAt) item.roundEndedAt = now();
      archive.save(item);
    }
    return { closed, kept, failed };
  }
  // Tabs that were busy when a challenge hit. They cannot be closed mid-action, so they stay
  // queued and are closed as soon as their action ends (perform's finally) or a sweep runs.
  // Stop-all must not leak a workflow tab just because it happened to be in flight.
  const challengeCloses = new Set();
  let drainingChallenges = null;
  function drainChallengeCloses() {
    if (drainingChallenges) return drainingChallenges;
    drainingChallenges = (async () => {
      for (const id of [...challengeCloses]) {
        const item = archive.get(id);
        if (!item || item.mode === 'closed' || !['agent', 'opening'].includes(item.mode)) {
          challengeCloses.delete(id);
          continue;
        }
        if (busy.has(id)) continue;
        if (await closeSession(item, 'challenge-stop')) challengeCloses.delete(id);
      }
    })().catch(() => {}).finally(() => { drainingChallenges = null; });
    return drainingChallenges;
  }
  // A tier-3 CHALLENGE is a whole-workflow stop, not a single-tab failure: no further
  // automation for this owner, the challenged tab stays with the human, and the workflow
  // round's other agent tabs close. A tier-2 challenge is a session pause only: the tab is
  // handed off, the owner keeps running and no sibling tab is closed, so `handoff_restore`
  // can take the session back and continue. The error keeps its CHALLENGE code and gains
  // partial fields so a later workflow can return them in its digest.
  // Sibling closes share a bounded deadline: the extension may serialize them behind an
  // in-flight open, and a challenge must not wait that out before reporting.
  // The caller's cleanup clock must start at the challenge, before the sibling sweep, or a
  // challenge path would get a fresh budget after the sweep and exceed the 2s bound. Every
  // path (open/read/scroll/extract/navigate) notifies exactly once.
  const notifyChallenge = (error, onChallenge) => {
    if (error.challengeNotified) return;
    if (typeof onChallenge === 'function') {
      onChallenge(error);
      error.challengeNotified = true;
    }
  };
  const challengeCleanupMs = 1800;
  async function stopAfterChallenge(session, error, { cleanupRemaining = null } = {}) {
    if (error.safetyHandled) return;
    error.safetyHandled = true;
    const tier = Number(error.details?.tier ?? 2);
    const hardStop = tier >= 3;
    if (hardStop) safety.challenge({ owner: session.owner, session: session.id, origin: session.origin, tier });
    const localDeadline = Date.now() + challengeCleanupMs;
    const remainingMs = () => cleanupRemaining ? cleanupRemaining() : Math.max(0, localDeadline - Date.now());
    try {
      // An open failure can still have created the tab (the extension hands a challenged tab
      // off itself), so an "opening" record gets the same handoff attempt as an agent one.
      // The extension flips the tab to human before it returns CHALLENGE, and that control
      // event can reach the host first: a "human" record must still be handed off here or the
      // tier-2 restore token is never minted. The bridge call is idempotent on a tab that is
      // already human and returns the tab id the token binds to.
      if (['agent', 'opening', 'human'].includes(session.mode) && bridge.ws) {
        const handoffMs = Math.min(2000, remainingMs());
        if (handoffMs > 0) {
          let timer;
          const handed = await Promise.race([
            bridge.call(session.id, 'handoff').catch(() => null),
            new Promise(resolve => {
              timer = setTimeout(() => resolve(null), handoffMs);
              timer.unref?.();
            })
          ]);
          clearTimeout(timer);
          if (handed?.mode) {
            session.mode = handed.mode;
            archive.log(session, 'challenge-handoff', handed.mode);
            // A tier-2 handoff is reversible for ten minutes; a tier-3 block never mints a
            // token, so the agent cannot come back to a locked or legally blocked host. The
            // token stays out of the details (redaction blanks it); the caller asks `handoff`.
            if (handed.mode === 'human' && Number(error.details?.tier ?? 2) === 2
              && issueRestore(session, handed.tabId)) {
              error.details = { ...(error.details || {}), restoreAvailable: true };
            }
          }
        }
      }
    } catch {
      archive.log(session, 'challenge-handoff', 'failed');
    }
    let closed = 0;
    // A tier-2 pause leaves sibling tabs alone; only a tier-3 hard block sweeps the round.
    for (const item of hardStop ? archive.all() : []) {
      if (item.id === session.id || item.roundId !== session.roundId) continue;
      if (!['agent', 'opening'].includes(item.mode)) continue;
      if (busy.has(item.id)) {
        challengeCloses.add(item.id);
        continue;
      }
      const remaining = remainingMs();
      if (remaining <= 0) {
        challengeCloses.add(item.id);
        continue;
      }
      const closedNow = await withDeadline(closeSession(item, 'challenge-stop'), remaining);
      if (closedNow.timedOut) challengeCloses.add(item.id);
      else if (closedNow.value) closed++;
      // A transient close failure (offline bridge, another in-flight close) must not leak the
      // tab: keep it queued for the next drain or sweep.
      else if (['agent', 'opening'].includes(item.mode)) challengeCloses.add(item.id);
    }
    error.partial = true;
    if (hardStop) {
      error.stopped = true;
      error.closedTabs = closed;
      error.details = {
        ...(error.details || {}),
        reason: 'challenge',
        stopped: true,
        queuedTabs: challengeCloses.size,
        closedTabs: closed
      };
      if (!error.message.includes('safety stop-all'))
        error.message = `${error.message}; safety stop-all active`;
      return;
    }
    // Tier 2: the session is paused by handing it to the person. Nothing owner-wide stops, so
    // a successful `handoff_restore` can continue immediately.
    error.stopped = false;
    error.details = {
      ...(error.details || {}),
      reason: 'challenge', paused: true, tier: 2
    };
    if (!error.message.includes('session paused'))
      error.message = `${error.message}; the session is paused for human takeover`;
  }
  // The first tab of a round and a same-origin child share one creation path: quota, the
  // session record, the bridge call and failure bookkeeping stay in one place.
  async function openTab({
    owner, round, url, name, keepLive = false, keepLiveMode, referrer, windowId, onSession, signal,
    onChallenge = null, cleanupRemaining = null
  }) {
    const requestedMode = normalizeKeepLiveMode(keepLiveMode, Boolean(keepLive));
    // The workflow hard cap (10) also bounds the per-round quota, so raising
    // TAB_FERRE_MAX_TABS_PER_ROUND cannot lift it.
    const roundLimit = Math.min(policy.maxTabsPerRound, safety.maxTabs);
    if (active().filter(item => item.owner === owner && item.roundId === round.id).length >= roundLimit)
      throw fail(`This round already has ${roundLimit} active tabs; close one or end the round`, 409, codes.QUOTA_EXCEEDED);
    if (active().length >= policy.globalTabs)
      throw fail('Close an existing session first', 409, codes.QUOTA_EXCEEDED);
    const session = {
      id: randomUUID(), origin: url.origin, name,
      roundId: round.id, roundName: round.name, roundWindowId: round.windowId, roundEnded: false,
      owner, mode: 'opening',
      created: now(), lastUsed: now(), leased: leases.has(owner),
      logs: [], ax: null, keepLive: requestedMode === 'live', keepLiveMode: requestedMode,
      settings: {}, lastAction: null
    };
    archive.save(session);
    // Batch callers use this to keep the record even when the bridge call never returns.
    onSession?.(session);
    try {
      const { value: opened, attempt } = await callWithRetry(session, 'open', {
        url: url.href, group: roundKey(owner, round.id), title: round.name,
        window: windowId, ...(referrer ? { referrer } : {}), keepLiveMode: requestedMode,
        // Pinning the seed makes a whole run reproducible; otherwise each session draws
        // its own seed and stays random across runs.
        ...(process.env.TAB_FERRE_RHYTHM_SEED ? { seed: process.env.TAB_FERRE_RHYTHM_SEED } : {})
      }, { signal });
      if (session.mode === 'opening') session.mode = opened?.mode || 'agent';
      if (opened?.keepLiveMode !== undefined || opened?.keepLive !== undefined) {
        const resolved = opened?.keepLiveMode ?? (opened?.keepLive ? 'live' : requestedMode);
        session.keepLiveMode = keepLiveModes.includes(resolved) ? resolved : requestedMode;
        session.keepLive = session.keepLiveMode === 'live';
      }
      if (Number.isInteger(opened?.windowId)) session.roundWindowId = opened.windowId;
      archive.log(session, 'open');
      // The retry fact belongs to this open result, not to the stored session: a later inspect
      // must not claim the session itself was retried.
      return { session, retried: attempt > 1 };
    } catch (error) {
      // A challenge during open must still hand the tab off (the extension may have created
      // it), so run the stop-all handler while the record is still "opening". Only then apply
      // the usual rejection rule. Notify the caller first so its cleanup clock starts before
      // the bounded sibling sweep.
      if (error.code === codes.CHALLENGE) {
        notifyChallenge(error, onChallenge);
        await stopAfterChallenge(session, error, { cleanupRemaining });
      }
      // A definite rejection (any 4xx) closes the record. A timeout or disconnect may still
      // have opened the tab, so keep it "opening" for inventory reconciliation and round-end
      // cleanup.
      if (session.mode === 'opening' && error.status >= 400 && error.status < 500) session.mode = 'closed';
      archive.log(session, 'open', 'failed');
      archive.prune();
      throw error;
    }
  }
  async function callWithRetry(session, action, args, { signal = null } = {}) {
    // One retry only when the extension proved the action never reached the browser, and only
    // inside the action's original budget; the second attempt gets the remainder.
    const deadline = now() + (Number.isFinite(bridge.timeoutMs) ? bridge.timeoutMs : 20_000);
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const value = await bridge.call(session.id, action, args, {
          ...(signal ? { signal } : {}),
          deadline
        });
        return { value, attempt };
      } catch (error) {
        const retry = attempt <= automaticRetryLimit && undispatched(error) && error.code !== codes.INTERRUPTED && now() < deadline;
        if (!retry) throw attempt > 1 ? withAttempt(error, attempt) : error;
        // Kept in the session log so a person can see the first attempt never acted.
        archive.log(session, action, 'retry');
      }
    }
  }
  // A download is one session action from dispatch to a moved file: a second download (or
  // any other action) on the same tab sees TAB_BUSY until it settles. Failures clean up
  // through the extension, never by unlinking a Chrome-owned path from the host.
  async function cancelDownload(session, downloadId) {
    try { await bridge.call(session.id, 'download_cancel', { downloadId }); } catch {}
  }
  async function releaseDownload(session, downloadId) {
    // The host already unlinked the Chrome source; removeFile can fail, and erase still runs
    // in the extension. A release failure must not turn a completed download into an error.
    try {
      await bridge.call(session.id, 'download_release', { downloadId, removeFile: true });
    } catch {}
  }
  function unavailableDownload(error) {
    // An older extension has no download action. Tell the person how to fix it instead of
    // surfacing the generic unknown-action code; upload gets the same rewrite once it lands.
    if (error?.code === codes.UNKNOWN_ACTION)
      return fail('Downloads need an updated TabFerre extension; reload it in chrome://extensions and retry',
        503, codes.UNAVAILABLE);
    return error;
  }
  async function downloadSession(session, args, options) {
    if (!policy.filesEnabled)
      throw fail('Downloads are disabled; set TAB_FERRE_FILES=1 on the host to enable them',
        503, codes.UNAVAILABLE);
    if (!home) throw fail('Downloads need a state directory', 503, codes.UNAVAILABLE);
    const name = args.path === undefined ? undefined : safeFilename(args.path);
    const timeout = args.timeout ?? 30_000;
    const started = now();
    let sent;
    try {
      sent = await callWithRetry(session, 'download',
        { ref: args.ref, ...(name && { name }), timeout }, { signal: options.signal });
    } catch (error) {
      if (error?.code === codes.COMMAND_TIMEOUT)
        throw fail('Download did not confirm; it may have started', 504, codes.OUTCOME_UNKNOWN);
      throw unavailableDownload(error);
    }
    const downloadId = sent.value?.downloadId;
    if (!Number.isInteger(downloadId) || downloadId < 0)
      throw fail('Download did not start', 502, codes.DOWNLOAD_FAILED);
    for (;;) {
      let status;
      try {
        status = await bridge.call(session.id, 'download_status',
          { downloadId, maxBytes: policy.downloadBytes }, { ...(options.signal ? { signal: options.signal } : {}) });
      } catch (error) {
        // One failed poll is not retried: the download may already be running, and a retry
        // could only duplicate work. Cancel what we know about and report an unknown outcome.
        await cancelDownload(session, downloadId);
        if (error?.code === codes.COMMAND_TIMEOUT || error?.code === codes.EXTENSION_OFFLINE)
          throw fail('Download status was lost; the file may have completed', 504, codes.OUTCOME_UNKNOWN);
        throw error;
      }
      if (!status || typeof status !== 'object') {
        await cancelDownload(session, downloadId);
        throw fail('Download returned no status', 502, codes.DOWNLOAD_FAILED);
      }
      const received = Number(status.bytesReceived) || 0;
      const total = Number(status.totalBytes) || 0;
      if (received > policy.downloadBytes || total > policy.downloadBytes) {
        await cancelDownload(session, downloadId);
        throw fail(`Download exceeds the ${policy.downloadBytes}-byte limit`, 413, codes.FILE_TOO_LARGE);
      }
      if (status.state === 'complete') {
        const source = typeof status.filename === 'string' ? status.filename : '';
        if (!source) {
          await cancelDownload(session, downloadId);
          throw fail('The completed download has no file', 502, codes.DOWNLOAD_FAILED);
        }
        const dir = sessionDownloadDir(home, session.id);
        const target = name || safeFilename(basename(source), { sanitize: true });
        let moved;
        try {
          moved = moveInto(source, dir, target);
        } catch (error) {
          await cancelDownload(session, downloadId);
          if ([codes.FILE_NOT_FOUND, codes.PATH_DENIED, codes.INVALID_REQUEST].includes(error?.code))
            throw error;
          throw fail('Could not move the completed download into the sandbox', 502, codes.DOWNLOAD_FAILED);
        }
        await releaseDownload(session, downloadId);
        return { value: { path: moved.path, name: moved.name, bytes: moved.bytes }, attempt: sent.attempt };
      }
      if (status.state === 'interrupted') {
        await cancelDownload(session, downloadId);
        const error = fail('The download failed', 502, codes.DOWNLOAD_FAILED);
        if (status.error) error.details = { chromeError: String(status.error).slice(0, 200) };
        throw error;
      }
      const elapsed = now() - started;
      // Chrome asks for a save location or confirms a dangerous file without changing state.
      // TabFerre never answers that prompt for the person; 10s is enough to notice it.
      if (!status.filename && elapsed >= 10_000) {
        await cancelDownload(session, downloadId);
        throw fail('Chrome is waiting for a save location or a dangerous-file confirmation; finish it in Chrome and retry',
          409, codes.HUMAN_CONTROL);
      }
      if (elapsed >= timeout) {
        await cancelDownload(session, downloadId);
        throw fail(`Download did not finish within ${timeout}ms`, 409, codes.DOWNLOAD_TIMEOUT);
      }
      const interval = elapsed < 10_000 ? 250 : 500;
      await sleep(Math.min(interval, Math.max(0, started + timeout - now())));
    }
  }
  // Only whole, empty per-session directories are removed on close. Files are user data and
  // a non-empty directory stays; cleanup never fails a close.
  function unavailableUpload(error) {
    // An older extension has no upload action. Name the fix instead of the generic code.
    if (error?.code === codes.UNKNOWN_ACTION)
      return fail('Uploads need an updated TabFerre extension; reload it in chrome://extensions and retry',
        503, codes.UNAVAILABLE);
    return error;
  }
  // The host owns every file decision: the directory, the per-file and total limits and the
  // realpath comparison. The extension only receives absolute paths that already passed.
  async function uploadSession(session, args, options) {
    const target = args.ref ?? args.selector;
    let files = 0;
    let bytes = 0;
    try {
      if (!policy.filesEnabled)
        throw fail('Uploads are disabled; set TAB_FERRE_FILES=1 on the host to enable them',
          503, codes.UNAVAILABLE);
      if (!policy.uploadDir)
        throw fail('Uploads need TAB_FERRE_UPLOAD_DIR on the host', 503, codes.UNAVAILABLE);
      const resolved = resolveUploads(policy.uploadDir, args.files, { maxBytes: policy.uploadBytes });
      files = resolved.length;
      bytes = resolved.reduce((sum, item) => sum + item.bytes, 0);
      const sent = await callWithRetry(session, 'upload', {
        ...(args.ref ? { ref: args.ref } : {}),
        ...(args.selector ? { selector: args.selector } : {}),
        files: resolved.map(item => item.path)
      }, { signal: options.signal });
      const count = sent.value?.files;
      if (!Number.isInteger(count) || count !== files)
        throw fail('Upload did not set every file', 502, codes.ACTION_FAILED);
      archive.log(session, 'upload', 'ok', { target, files, bytes, code: 'ok' });
      return { value: { files, bytes }, attempt: sent.attempt };
    } catch (raw) {
      const error = unavailableUpload(raw);
      // The audit keeps the decision, never the paths or the bytes themselves.
      archive.log(session, 'upload', 'failed', { target, files, bytes, code: error?.code || codes.ACTION_FAILED });
      throw error;
    }
  }
  function removeEmptyDownloadDir(id) {
    if (!home) return;
    try { rmdirSync(sessionDownloadDir(home, id, { create: false })); } catch {}
  }
  function sessionFor(actor, id) {
    const session = archive.get(id);
    if (!session || session.owner !== actor.owner) throw fail('Unknown session', 404, codes.UNKNOWN_SESSION);
    return session;
  }

  // Polls the page for a login outcome. The extension only reports the current shape; the
  // classification order lives here so success and failure stay mutually exclusive: challenge
  // wins, success needs the password field gone AND either a URL change or the form gone, and
  // failure needs the password field still present with an error signal. A plain URL change is
  // never success, and a failed attempt is reported once without any retry.
  async function loginResult(session, args, options = {}) {
    const timeoutMs = Math.min(20_000, Math.max(250, Number(args.timeoutMs) || 8_000));
    let baseline = null;
    if (args.snapshotId !== undefined) {
      if (session.ax?.snapshotId !== args.snapshotId || session.loginBaseline?.snapshotId !== args.snapshotId)
        throw fail('The login snapshot is stale; run tab_ferre_login again', 409, codes.STALE_REF);
      baseline = session.loginBaseline;
    } else if (session.loginBaseline && session.ax?.snapshotId === session.loginBaseline.snapshotId) {
      baseline = session.loginBaseline;
    }
    // A success must have seen a password field at some point. Without a login snapshot the
    // first poll supplies the baseline, so a page that already has no password cannot be
    // mistaken for a completed login just because the URL later changed.
    let sawPassword = Boolean(baseline?.hadPassword || baseline?.passwordRef);
    const started = now();
    let last = null;
    for (;;) {
      let probe = null;
      try {
        probe = await bridge.call(session.id, 'login_state', { baseline }, {
          ...(options.signal ? { signal: options.signal } : {}),
          deadline: now() + Math.min(5_000, Math.max(250, timeoutMs))
        });
      } catch (error) {
        if (error?.code !== codes.DOCUMENT_LOADING) throw error;
      }
      if (probe?.baseline && !baseline) {
        baseline = probe.baseline;
        sawPassword = Boolean(baseline.hadPassword);
      }
      if (probe?.challenge?.tier > 0)
        return { result: 'challenge', signals: ['challenge'], url: probe.url, challenge: probe.challenge };
      if (probe) {
        last = probe;
        if (probe.passwordPresent) sawPassword = true;
        const passwordGone = !probe.passwordPresent;
        if (passwordGone && sawPassword && (probe.urlChanged || probe.formGone)) {
          const signals = ['password_field_gone'];
          if (probe.urlChanged) signals.push('url_changed');
          if (probe.formGone) signals.push('form_gone');
          return { result: 'success', signals, url: probe.url, challenge: { tier: 0, kinds: [] } };
        }
        if (!passwordGone && probe.errorSignal)
          return {
            result: 'failed', signals: ['password_field_present', 'error_text'],
            url: probe.url, challenge: { tier: 0, kinds: [] }
          };
      }
      const remaining = timeoutMs - (now() - started);
      if (remaining <= 0) break;
      await sleep(Math.min(250, remaining));
    }
    const signals = [];
    if (last?.passwordPresent) signals.push('password_field_present');
    signals.push('timeout');
    return {
      result: 'unconfirmed', signals, url: last?.url || session.ax?.url || session.url,
      challenge: { tier: 0, kinds: [] }
    };
  }
  // The secret only exists in the payload of one native command. It is never written to the
  // session, the archive, an audit record or a result; the returned shape is rebuilt here so
  // an extension field can never leak through.
  async function secretFill(session, args, options = {}) {
    if (typeof auth?.resolve !== 'function')
      throw fail('Credential vault unavailable', 503, codes.AUTH_BACKEND_UNAVAILABLE);
    let grant;
    try {
      grant = await auth.resolve(args.grantId);
    } catch (error) {
      recordAudit({
        op: 'secret_fill', origin: session.origin, grantId: args.grantId,
        result: 'failed', reason: error?.code || codes.AUTH_GRANT_MISSING
      });
      throw error;
    }
    if (grant?.grant?.origin !== session.origin) {
      recordAudit({
        op: 'secret_fill', origin: session.origin, grantId: args.grantId,
        result: 'failed', reason: codes.AUTH_ORIGIN_MISMATCH
      });
      throw fail('Grant origin does not match the session origin', 403, codes.AUTH_ORIGIN_MISMATCH);
    }
    const fillToken = randomUUID();
    fillTokens.set(fillToken, {
      session: session.id, ref: args.ref, grantId: args.grantId, expiresAt: now() + fillTokenTtlMs
    });
    for (const [token, entry] of fillTokens)
      if (entry.expiresAt <= now()) fillTokens.delete(token);
    const payload = { ref: args.ref, value: grant.secret, submit: args.submit === true, fillToken };
    try {
      const result = await bridge.call(session.id, 'secret_fill', payload, {
        ...(options.signal ? { signal: options.signal } : {}),
        deadline: now() + (Number.isFinite(bridge.timeoutMs) ? bridge.timeoutMs : 20_000)
      });
      recordAudit({
        op: 'secret_fill', origin: session.origin, grantId: args.grantId,
        usernameHash: hashUsername(grant.grant.username), result: 'ok'
      });
      // The extension reports {tier,kinds}; an older one reports a reasons array (always tier 2).
      const reported = result?.challenge;
      const challenge = Array.isArray(reported)
        ? { tier: reported.length ? 2 : 0, kinds: reported.map(String).slice(0, 8) }
        : { tier: Number(reported?.tier) || 0,
            kinds: Array.isArray(reported?.kinds) ? reported.kinds.map(String).slice(0, 8) : [] };
      const submit = result?.submit && typeof result.submit === 'object'
        ? { ok: result.submit.ok === true,
            ...(typeof result.submit.method === 'string' && { method: result.submit.method }),
            ...(typeof result.submit.code === 'string' && { code: result.submit.code }),
            ...(typeof result.submit.reason === 'string' && { reason: result.submit.reason }) }
        : undefined;
      return {
        filled: result?.filled === true,
        submitted: result?.submitted === true,
        ref: args.ref,
        origin: session.origin,
        ...(submit && { submit }),
        challenge
      };
    } catch (error) {
      recordAudit({
        op: 'secret_fill', origin: session.origin, grantId: args.grantId,
        usernameHash: grant.grant.username ? hashUsername(grant.grant.username) : undefined,
        result: 'failed', reason: error?.code || codes.ACTION_FAILED
      });
      if (error && typeof error === 'object')
        error.message = redactSecretFill(error.message).slice(0, 500);
      throw error;
    } finally {
      payload.value = '';
      grant.secret = '';
      fillTokens.delete(fillToken);
    }
  }

  const workspace = {
    status,
    // Internal quota seam for the workflow scheduler: how many tabs the owner's current round
    // and the host can still hold. Batch tools keep their own all-or-nothing pre-check; this
    // lets a workflow size an open_batch to the free slots instead of failing the whole batch.
    quota(owner) {
      const round = activeRound(owner);
      const roundCap = Math.min(policy.maxTabsPerRound, safety.maxTabs);
      const inRound = round
        ? active().filter(item => item.owner === owner && item.roundId === round.id).length
        : 0;
      const ownerActive = active().filter(item => item.owner === owner).length;
      return {
        roundCap, inRound, roundRoom: Math.max(0, roundCap - inRound),
        roundCreated: round ? round.created : null,
        ownerActive,
        globalTabs: policy.globalTabs, activeTabs: active().length,
        globalRoom: Math.max(0, policy.globalTabs - active().length)
      };
    },
    safetyStatus(actor) {
      return safety.status(actor.owner);
    },
    heartbeat(owner) {
      leases.set(owner, now());
      return { leased: true };
    },
    list(actor, args = {}) {
      if (args.needs_human !== undefined && typeof args.needs_human !== 'boolean')
        throw fail('Invalid needs_human; expected a boolean', 400, codes.INVALID_REQUEST);
      const needsHuman = args.needs_human === true;
      return sessions()
        .filter(item => item.owner === actor.owner)
        .filter(item => !needsHuman || item.mode === 'human')
        .sort((left, right) => right.created - left.created)
        .map(summary);
    },
    inspect(actor, id, args = {}) {
      const session = sessionFor(actor, id);
      session.lastUsed = now();
      archive.save(session);
      const sections = Array.isArray(args.sections) ? new Set(args.sections) : null;
      const keepLiveMode = normalizeKeepLiveMode(session.keepLiveMode, Boolean(session.keepLive));
      const include = name => !sections || sections.has(name);
      return {
        ...summary(session),
        ...(include('logs') ? { logs: session.logs } : {}),
        ...(include('ax') ? { ax: redactUrlField(session.ax) } : {}),
        keepLive: keepLiveMode === 'live',
        keepLiveMode,
        settings: session.settings || {},
        ...(include('console') ? { console: session.console || [] } : {}),
        ...(include('errors') ? { errors: session.errors || [] } : {})
      };
    },
    async open(owner, args, started, options = {}) {
      validate({
        url: inputs.navigate.url,
        name: { type: 'string', maxLength: 24, optional: true },
        new_round: { ...newRoundSpec, optional: true },
        keepLive: { type: 'boolean', optional: true },
        keepLiveMode: { type: 'string', enum: keepLiveModes, optional: true }
      }, args);
      if (args.keepLive !== undefined && args.keepLiveMode !== undefined)
        throw fail('open accepts keepLive or keepLiveMode, not both', 400, codes.INVALID_REQUEST);
      const url = webUrl(args.url);
      if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
      const currentRound = activeRound(owner);
      const replaces = Boolean(args.new_round && currentRound && currentRound.created < started);
      const tabs = currentRound && !replaces
        ? active().filter(item => item.owner === owner && item.roundId === currentRound.id).length + 1
        : 1;
      await safety.guardNavigation(owner, { origin: url.href, tabs, signal: options.signal });
      let round = currentRound, fresh = false;
      // A concurrent sibling that started before this round existed joins it; a later request
      // that explicitly starts a new round supersedes it.
      if (args.new_round && round && round.created < started) {
        const ended = await closeRound(round.id, 'superseded');
        if (ended.failed) throw fail('Close the previous round before opening a new one', 409, codes.ROUND_BUSY);
        round = null;
      }
      if (!round) {
        round = { id: randomUUID(), owner, name: roundLabel(args.name, url), created: now(), windowId: undefined };
        fresh = true;
      }
      const opened = await openTab({
        owner, round, url, name: fresh ? round.name : url.host, windowId: round.windowId,
        keepLive: Boolean(args.keepLive), keepLiveMode: args.keepLiveMode,
        signal: options.signal, onChallenge: options.onChallenge,
        cleanupRemaining: options.cleanupRemaining
      });
      return { ...summary(opened.session), ...(opened.retried ? { retried: true } : {}) };
    },
    async endRound(owner, args = {}) {
      validate({}, args || {});
      const rounds = liveRounds(owner);
      if (!rounds.length) {
        safety.resume(owner);
        return { closed: 0, kept: 0, failed: 0 };
      }
      if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
      const totals = { closed: 0, kept: 0, failed: 0 };
      for (const round of rounds) {
        const result = await closeRound(round.id, 'round-end');
        totals.closed += result.closed;
        totals.kept += result.kept;
        totals.failed += result.failed;
        if (result.failures) totals.failures = [...(totals.failures || []), ...result.failures];
      }
      // Ending the workflow lifts its stop-all. A failed cleanup keeps the stop in place.
      if (!totals.failed) safety.resume(owner);
      return totals;
    },
    async release(owner) {
      leases.delete(owner);
      const result = await endOwned(owner, 'released');
      safety.resume(owner);
      return { closed: result.closed, failed: result.failed };
    },
    async perform(actor, id, action, args, options = {}) {
      const session = sessionFor(actor, id);
      session.lastUsed = now();
      if (!Object.hasOwn(inputs, action))
        throw fail('Action not allowed', 403, codes.FORBIDDEN);
      // The raw-URL flag is internal only: it is a module-private symbol set by this process
      // for a workflow call, never decoded from client JSON, so an external caller cannot
      // request raw tokens. Object.hasOwn avoids inherited or truthy lookalikes.
      const internal = Boolean(options.internalRaw) ||
        (args && typeof args === 'object' && Object.hasOwn(args, internalRaw));
      // Validate the client-visible shape first; `raw` is a host-only field the extension reads
      // and is added after validation so it can never be requested through a public schema.
      validateAction(action, args);
      if (internal && action === 'extract') {
        const rawFields = Object.entries(args.fields || {})
          .filter(([, field]) => field && field.kind === 'attr' && ['href', 'src'].includes(field.attribute))
          .map(([name]) => name);
        if (rawFields.length) args.raw = rawFields;
      }
      if (action === 'navigate' && webUrl(args.url).origin !== session.origin)
        throw fail('Navigation outside the session origin', 400, codes.ORIGIN_MISMATCH);
      // A challenge stop blocks automation for this owner; close/handoff stay available so
      // the agent can clean up. Humanization cannot be switched off on high-risk sites.
      safety.assertNotStopped(session.owner, action);
      safety.assertHumanized(session.origin, args.humanize);
      if (session.mode === 'closed')
        throw fail('Session is closed; open a new tab', 404, codes.NO_SUCH_TAB);
      if (session.mode === 'opening')
        throw fail('Session is still opening; inspect it before retrying', 409, codes.DOCUMENT_LOADING);
      // A session that hit its rate limit twice stays parked until the window ends. This is a
      // short cooldown, not the 24h safety stop: the round keeps running and close stays open.
      if (session.rateLimit?.lockedUntil > now() && !['close', 'handoff', 'interrupt'].includes(action)) {
        const limit = session.rateLimit.lockedUntil;
        const error = fail(`Rate-limit cooldown until ${iso(limit)}; wait before retrying`, 429, codes.RATE_LIMITED);
        error.details = { tier: 1, cooldownUntil: iso(limit), remainingMs: Math.max(0, limit - now()), retriesLeft: 0 };
        throw error;
      }
      if (action === 'interrupt' && session.mode === 'human')
        return { mode: 'human', interrupted: false, ...(existingRestore(session) || {}) };
      if (session.mode !== 'agent' && action !== 'handoff_restore' && action !== 'close') {
        if (action === 'handoff' && session.mode === 'human')
          return { mode: 'human', ...(existingRestore(session) || {}) };
        throw fail('The user has control; wait for them to click “交还 Agent” in the page dock, then take a fresh snapshot',
          409, codes.HUMAN_CONTROL);
      }
      // interrupt is the person's escape hatch: it must reach the extension while another
      // command is still busy, so it bypasses the busy gate and takes no exclusive slot.
      if (busy.has(id) && action !== 'handoff' && action !== 'interrupt')
        throw fail('Session is busy; retry after observing it', 409, codes.TAB_BUSY);
      const gate = confirmationGate(session, action, args);
      if (gate?.result) return gate.result;
      if (gate) args = gate.args;
      const exclusive = action !== 'handoff' && action !== 'interrupt';
      if (exclusive) busy.add(id);
      // The legacy page-level credential path stays for one release; its use is recorded so
      // the migration off it is visible before v2 removes it.
      const deprecatedCredentials = action === 'set' && args?.setting === 'credentials';
      try {
        // open, navigate, reload and a new-tab click are the navigation paths: they consume
        // pacing. back/forward stay out of the count (they only replay history).
        if (action === 'navigate' || action === 'reload' || (action === 'click' && args.new_tab)) {
          const tabs = action === 'click' && args.new_tab
            ? active().filter(item => item.roundId === session.roundId && item.mode !== 'closed').length + 1
            : null;
          await safety.guardNavigation(session.owner, { origin: session.origin, tabs });
        }
        const sent = action === 'download'
          ? await downloadSession(session, args, options)
          : action === 'upload'
          ? await uploadSession(session, args, options)
          : action === 'handoff_restore'
            ? { value: await restoreHandoff(session, args), attempt: 1 }
            : action === 'secret_fill'
            ? { value: await secretFill(session, args, options), attempt: 1 }
            : action === 'login_result'
              ? { value: await loginResult(session, args, options), attempt: 1 }
              : action === 'keep_live'
                ? await callWithRetry(session, action,
                  { mode: normalizeKeepLiveMode(args.mode, Boolean(args.enabled)) }, { signal: options.signal })
                : await callWithRetry(session, action, args, { signal: options.signal });
        let result = sent.value;
        if (sent.attempt > 1) result = { ...result, retried: true };
        if (action === 'click' && args.new_tab) {
          const target = webUrl(result.newTabUrl);
          if (target.origin !== session.origin) throw fail('New-tab link leaves the session origin', 409, codes.ORIGIN_MISMATCH);
          const roundId = session.roundEnded ? randomUUID() : (session.roundId || randomUUID());
          const roundName = session.roundEnded ? target.host : (session.roundName || target.host);
          const { session: child } = await openTab({
            owner: session.owner,
            round: { id: roundId, name: roundName, windowId: session.roundWindowId },
            url: target,
            name: target.host,
            keepLiveMode: normalizeKeepLiveMode(session.keepLiveMode, Boolean(session.keepLive)),
            referrer: result.referrer,
            windowId: session.roundWindowId,
            onChallenge: options.onChallenge, cleanupRemaining: options.cleanupRemaining
          });
          result.newTab = summary(child);
        }
        if (['handoff', 'close', 'handoff_restore', 'interrupt'].includes(action) && result?.mode) session.mode = result.mode;
        // A handoff result carries the restore capability back to the caller; the map keeps
        // only what redemption needs, and the token itself is never written to the archive.
        if ((action === 'handoff' || action === 'interrupt') && session.mode === 'human') {
          const restore = issueRestore(session, result?.tabId);
          result = restore ? { ...result, ...restore } : result;
        }
        if (action === 'close') dropRestore(session.id);
        if (action === 'close' && session.mode === 'closed') removeEmptyDownloadDir(session.id);
        if (action === 'snapshot') {
          const snapshotId = randomUUID();
          const full = { ...result, snapshotId };
          const previous = session.ax;
          session.ax = full;
          session.axAt = now();
          // After an action most refs the agent holds are still valid, and the full tree is the
          // expensive part of a task, so the default answer is the delta from the previous
          // snapshot. Observations (read, snapshot) do not change the page, and a handoff gives
          // the tab to a person who may change it, so those keep returning the full tree;
          // --full asks for it explicitly. A delta whose base is no longer the current document
          // (navigation, reload) cannot be trusted, so it falls back to the full snapshot with
          // sinceStale.
          const observed = ['snapshot', 'read', 'handoff', 'handoff_restore', 'interrupt'].includes(session.lastAction);
          const since = args.since ??
            (args.full || !previous || observed ? undefined : previous.snapshotId);
          if (since) {
            result = previous?.snapshotId === since && previous.document === full.document
              ? snapshotDelta(previous, full, snapshotId)
              : { ...full, sinceStale: true };
          } else result = full;
        }
        if (action === 'login') {
          const snapshotId = randomUUID();
          const forms = Array.isArray(result.forms) ? result.forms : [];
          session.ax = {
            document: result.document, title: result.title, url: result.url, frame: result.frame,
            nodes: result.nodes || [], truncated: Boolean(result.truncated), snapshotId
          };
          session.axAt = now();
          const top = forms[0];
          session.loginBaseline = top
            ? {
                snapshotId, url: result.url, frame: top.frame, formIndex: top.formIndex,
                hasForm: top.hasForm !== false, passwordRef: top.passwordRef,
                hadPassword: Boolean(top.passwordRef)
              }
            : {
                snapshotId, url: result.url, frame: result.frame,
                formIndex: -1, hasForm: false, passwordRef: null
              };
          result = {
            snapshotId,
            forms: forms.map(({ frame, formIndex, hasForm, ...form }) => form),
            challenge: result.challenge || { tier: 0, kinds: [] }
          };
        }
        if (action === 'keep_live') {
          const requested = normalizeKeepLiveMode(args.mode, Boolean(args.enabled));
          const mode = result.keepLiveMode !== undefined
            ? normalizeKeepLiveMode(result.keepLiveMode, Boolean(result.keepLive))
            : result.keepLive !== undefined
              ? normalizeKeepLiveMode(undefined, Boolean(result.keepLive))
              : requested;
          session.keepLiveMode = mode;
          session.keepLive = mode === 'live';
          result = { ...result, keepLive: mode === 'live', keepLiveMode: mode };
        }
        if (action === 'extract') {
          const raws = takeRawHrefs(result);
          if (raws) rawStore.set(result, raws);
        }
        if (action === 'set') session.settings = { ...(session.settings || {}), ...(result.settings || {}) };
        if (action === 'console') session.console = args.clear ? [] : (result.console || []);
        if (action === 'errors') session.errors = args.clear ? [] : (result.errors || []);
        // upload writes its own record with the target, file count, byte total and result.
        if (action !== 'upload') archive.log(session, action);
        // Remembers whether the next default snapshot should be a delta (an action happened)
        // or the full tree (the page was only observed).
        session.lastAction = action;
        if (deprecatedCredentials)
          recordAudit({ op: 'deprecated_credentials_path', origin: session.origin, result: 'ok' });
        if (session.mode === 'closed') archive.prune();
        return publicResult(action, args, result);
      } catch (error) {
        if (action !== 'upload') archive.log(session, action, 'failed');
        if (deprecatedCredentials)
          recordAudit({
            op: 'deprecated_credentials_path', origin: session.origin,
            result: 'failed', reason: error?.code || codes.ACTION_FAILED
          });
        if (error.code === codes.CHALLENGE) {
          const tier = Number(error.details?.tier ?? 2);
          if (tier <= 1) {
            // A rate limit is not a takeover: the tab stays with the agent, the round keeps
            // running and nothing is handed over. One retry per window is allowed; a second
            // trigger locks this session until the window ends.
            const at = now();
            const limit = session.rateLimit || (session.rateLimit = { hits: 0, windowUntil: 0, lockedUntil: 0 });
            if (limit.windowUntil <= at) { limit.hits = 0; limit.windowUntil = at + rateLimitCooldownMs; }
            limit.hits += 1;
            const retriesLeft = Math.max(0, 1 - (limit.hits - 1));
            if (!retriesLeft) limit.lockedUntil = limit.windowUntil;
            error.details = {
              ...(error.details || {}), tier: 1,
              cooldownUntil: iso(limit.windowUntil), remainingMs: Math.max(0, limit.windowUntil - at), retriesLeft
            };
            error.message = retriesLeft
              ? `${error.message}; one retry is allowed in this session before the cooldown locks it`
              : `${error.message}; rate-limit cooldown until ${iso(limit.windowUntil)}`;
          } else {
            // Tier 3 keeps the tab with the person, but the agent never returns: no token is
            // minted and only this tier writes the persisted 24h safety cooldown.
            if (tier >= 3) session.restoreBlocked = true;
            notifyChallenge(error, options.onChallenge);
            await stopAfterChallenge(session, error, { cleanupRemaining: options.cleanupRemaining });
          }
        }
        throw error;
      } finally {
        if (exclusive) {
          busy.delete(id);
          // A challenge may have queued this tab for closure while it was in flight.
          if (challengeCloses.size) void drainChallengeCloses().catch(() => {});
        }
      }
    },
    bridgeEvent(event) {
      if (event.type === 'inventory') {
        for (const session of archive.all()) {
          if (session.mode === 'closed') continue;
          const peer = event.sessions.find(item => item.id === session.id);
          session.mode = peer && ['agent', 'human'].includes(peer.mode) ? peer.mode : 'closed';
          if (session.mode === 'closed' && !session.closedReason) session.closedReason = 'external';
          archive.log(session, 'reconnected', session.mode);
        }
        archive.prune();
      } else {
        const session = archive.get(event.session);
        if (!session || session.mode === 'closed') return;
        // The extension lost its debugger without the person taking the tab; keep the mode
        // and record why, so the agent reads a real error instead of a silent handoff.
        if (event.debugger?.detached) {
          archive.log(session, 'debugger_detached', String(event.debugger.detached));
          return;
        }
        if (!['agent', 'human', 'closed'].includes(event.mode)) return;
        session.mode = event.mode;
        // The extension only reports this when Chrome removed the tab; host-initiated closes
        // record their own reason in closeSession.
        if (session.mode === 'closed' && !session.closedReason) session.closedReason = 'external';
        archive.log(session, 'control', event.mode);
        // URL fields on the event are page-controlled, so they are redacted before they reach
        // the on-disk log; inspect exposes the log to the agent.
        if (event.download?.action === 'blocked' || event.download?.action === 'unattributed') {
          archive.log(session, `download_${event.download.action}`, String(event.download.reason || 'ok'), {
            origin: redactUrl(String(event.download.origin || '').slice(0, 2_000)),
            url: redactUrl(String(event.download.url || '').slice(0, 2_000))
          });
        }
        archive.prune();
      }
    },
    async sweep() {
      if (reaping) return;
      reaping = true;
      try {
        // Drain challenge-queued tabs even if no further action releases them.
        if (challengeCloses.size) await drainChallengeCloses();
        const current = now();
        for (const [owner, seen] of leases) {
          if (current - seen <= policy.leaseMs) continue;
          leases.delete(owner);
          await endOwned(owner, 'lease-expired');
        }
        if (bridge.ws) {
          for (const round of liveRounds()) {
            // Leased owners have a heartbeat; their rounds close after a short idle window.
            if (!leases.has(round.owner)) continue;
            if (round.members.some(item => busy.has(item.id))) continue;
            if (current - round.lastUsed <= policy.roundIdleMs) continue;
            await closeRound(round.id, 'round-idle');
          }
          // Unleased CLI rounds get a much longer window so a forgotten CLI agent cannot leave
          // tabs open forever.
          for (const round of liveRounds()) {
            if (leases.has(round.owner)) continue;
            if (round.members.some(item => busy.has(item.id))) continue;
            if (current - round.lastUsed <= policy.cliRoundIdleMs) continue;
            await closeRound(round.id, 'round-idle');
          }
        }
        for (const session of archive.all()) {
          if (session.roundId && !session.roundEnded && !session.leaseExpired) continue;
          if ((!session.leased && !session.leaseExpired) || session.mode !== 'agent' || busy.has(session.id)) continue;
          if (session.leaseExpired || current - (session.lastUsed || session.created) > policy.idleMs)
            await closeSession(session, session.leaseExpired ? 'lease-expired' : 'idle');
        }
      } finally {
        reaping = false;
      }
    }
  };

  // Multi-session batch primitives (read_many / close_many / open_many). They schedule the
  // ordinary single-session path in parallel, so per-session queues, control transitions and
  // archive logging stay identical to one-by-one calls. `options` is the internal seam for
  // workflow/safety callers: caps can only be lowered, and guard({ action, count }) may throw
  // (for example CHALLENGE) to stop scheduling new work. open_many calls guard immediately
  // before every open with count 1, so a rate limiter charges each navigation exactly once;
  // read_many calls it before every read with count 0. Closing is never guarded: cleanup has
  // to run.
  const batchConcurrency = (requested, length, options) => Math.max(1, Math.min(
    manyMaxConcurrency,
    Number.isInteger(options.maxConcurrency) ? options.maxConcurrency : manyMaxConcurrency,
    requested ?? Math.min(9, length)
  ));

  const readWithLoadingRetry = async (actor, id, options = {}) => {
    for (let attempt = 0; ; attempt++) {
      try { return await workspace.perform(actor, id, 'read', {}, options); }
      catch (error) {
        if (error.code !== codes.DOCUMENT_LOADING || attempt >= manyLoadingRetries) throw error;
        await sleep(manyLoadingRetryMs);
      }
    }
  };

  workspace.readMany = async (actor, args, options = {}) => {
    validate(readManyProperties, args);
    const ids = args.sessions;
    const concurrency = batchConcurrency(args.concurrency, ids.length, options);
    const maxChars = args.maxChars ?? manyDefaultChars;
    const includeText = args.includeText !== false;
    const guard = typeof options.guard === 'function' ? options.guard : null;
    const startedAt = now();
    let halt = null, challenge = false, closedByChallenge = 0;
    const results = await mapLimit(ids, concurrency, async (id, index) => {
      const item = { index, session: id, ok: false, elapsedMs: 0 };
      if (halt) return { ...item, skipped: 'stopped' };
      if (guard) {
        try { await guard({ action: 'read', count: 0 }); }
        catch (error) {
          halt = halt || batchHalt('guard', error);
        }
      }
      if (halt) return { ...item, skipped: 'stopped' };
      const itemStarted = now();
      try {
        const session = sessionFor(actor, id);
        // A batch never reads from a page the user holds.
        if (session.mode === 'human') return { ...item, skipped: 'human', elapsedMs: now() - itemStarted };
        // Safety gate for reads: stop-all stops scheduling without charging a navigation
        // token (count 0). Closing is never gated.
        try {
          await safety.guardNavigation(actor.owner, { origin: session.origin, count: 0 });
        } catch (error) {
          halt = halt || batchHalt('guard', error);
          return { ...item, skipped: 'stopped', elapsedMs: now() - itemStarted };
        }
        const read = await readWithLoadingRetry(actor, id, options);
        const text = typeof read?.text === 'string' ? read.text : '';
        // A batch read is a snippet surface: redact first, then cut to maxChars, so a cut can
        // never expose half a credential. `title` is deliberately left as the page reported it
        // (AC-17): only the bulk text copy is redacted, the direct read is not.
        const safeText = includeText ? redactText(text) : '';
        return {
          ...item, ok: true,
          title: read?.title ?? '', url: redactUrl(read?.url ?? ''),
          ...(includeText ? { text: safeText.length > maxChars ? safeText.slice(0, maxChars) : safeText } : {}),
          ...(read?.readyState ? { readyState: read.readyState } : {}),
          truncated: Boolean(read?.truncated) || (includeText && safeText.length > maxChars),
          elapsedMs: now() - itemStarted
        };
      } catch (error) {
        if (error.code === codes.CHALLENGE) {
          challenge = true;
          // perform() already notified and ran the bounded sibling sweep for a read challenge.
          // Its closed tabs belong to this call's accounting; closing them again is skipped.
          closedByChallenge += Number.isInteger(error.closedTabs) ? error.closedTabs : 0;
          notifyChallenge(error, options.onChallenge);
          halt = halt || batchHalt('challenge', error);
        } else if (error.code === codes.HUMAN_CONTROL) {
          return { ...item, skipped: 'human', elapsedMs: now() - itemStarted };
        } else if (args.failFast) {
          halt = halt || batchHalt('fail_fast', error);
        }
        return { ...item, ...redactError(error), elapsedMs: now() - itemStarted };
      }
    });
    // Cap the payload in input order: ten full reads would otherwise flood the model context.
    let truncated = false;
    if (includeText) {
      let budget = manyMaxTotalChars;
      for (const item of results) {
        if (!item.ok || typeof item.text !== 'string') continue;
        if (item.text.length > budget) {
          item.text = item.text.slice(0, Math.max(0, budget));
          item.truncated = true;
          truncated = true;
        }
        budget -= item.text.length;
      }
    }
    return {
      ok: !halt, count: ids.length, concurrency, elapsedMs: now() - startedAt,
      errors: results.filter(item => !item.ok && !item.skipped).length,
      skipped: results.filter(item => item.skipped).length,
      ...(truncated ? { truncated: true } : {}),
      ...(challenge ? { challenge: true } : {}),
      ...(closedByChallenge ? { closedByChallenge } : {}),
      ...(halt ? { stopped: true } : {}),
      // Every halt form (guard/fail_fast/challenge) exposes the producer's protocol fields, not
      // just guard: AC-10 requires code/hasSecret/details on the halt envelope itself.
      ...(halt ? haltFields(halt) : {}),
      results
    };
  };

  workspace.closeMany = async (actor, args, options = {}) => {
    validate(closeManyProperties, args);
    const ids = args.sessions;
    const concurrency = batchConcurrency(args.concurrency, ids.length, options);
    const keepHuman = args.keepHuman !== false;
    const startedAt = now();
    const results = await mapLimit(ids, concurrency, async (id, index) => {
      const itemStarted = now();
      const item = { index, session: id, ok: false, elapsedMs: 0 };
      let session;
      try { session = sessionFor(actor, id); }
      catch (error) {
        return { ...item, ...redactError(error, codes.UNKNOWN_SESSION), elapsedMs: now() - itemStarted };
      }
      if (session.mode === 'closed') return { ...item, ok: true, skipped: 'closed', elapsedMs: now() - itemStarted };
      if (session.mode === 'human' && keepHuman)
        return { ...item, skipped: 'human', elapsedMs: now() - itemStarted };
      try {
        if (session.mode === 'opening') {
          if (!(await closeSession(session, 'closed')))
            throw fail('Session is busy; retry after observing it', 409, codes.TAB_BUSY);
        } else {
          await workspace.perform(actor, id, 'close', {});
        }
        return { ...item, ok: true, closed: true, elapsedMs: now() - itemStarted };
      } catch (error) {
        return { ...item, ...redactError(error), elapsedMs: now() - itemStarted };
      }
    });
    const failed = results.filter(item => !item.ok && !item.skipped).length;
    return {
      ok: failed === 0, count: ids.length,
      closed: results.filter(item => item.closed).length,
      skipped: results.filter(item => item.skipped).length,
      failed, concurrency, elapsedMs: now() - startedAt, results
    };
  };

  workspace.openMany = async (owner, args, started, options = {}) => {
    validate(openManyProperties, args);
    if (args.keepLive !== undefined && args.keepLiveMode !== undefined)
      throw fail('open_many accepts keepLive or keepLiveMode, not both', 400, codes.INVALID_REQUEST);
    const keepLiveMode = normalizeKeepLiveMode(args.keepLiveMode, Boolean(args.keepLive));
    const waitSignal = options.signal || null;
    const waitAbort = () => waitSignal?.aborted === true;
    if (waitAbort()) throw fail('Workflow wait cancelled', 409, codes.STOPPED);
    const urls = args.urls.map(webUrl);
    const origin = urls[0].origin;
    if (urls.some(url => url.origin !== origin))
      throw fail('open_many requires every URL to share one origin', 400, codes.INVALID_REQUEST);
    const referrer = sameOriginReferrer(args.referrer, origin);
    // Bulk-opening deep links looks more like a script than clicking from a feed; high-risk
    // sites get no direct-open escape hatch.
    if (!referrer && isHighRisk(origin))
      throw fail('This site requires a same-origin referrer for open_many', 400, codes.INVALID_REQUEST);
    if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
    // Whole-batch safety gate, before any quota is reserved: profile validity and stop-all
    // reject the batch as a unit. This runs even when a workflow supplies its own
    // guard, so the internal seam can add checks but never bypass the governor. `maxTabs`
    // from the result is the profile's total tab budget (safe 4 / balanced 7 / fast 10) and
    // caps the seats below, including seats claimed by concurrent batches.
    const explicitGuard = typeof options.guard === 'function' ? options.guard : null;
    const budget = safety.guardBatch({ owner, origin, tabs: urls.length });
    const concurrency = batchConcurrency(args.concurrency, urls.length, options);
    const maxTabs = Math.max(1, Math.min(
      manyMaxTabs, Number.isInteger(options.maxTabs) ? options.maxTabs : manyMaxTabs
    ));
    if (urls.length > maxTabs)
      throw fail(`This batch can open at most ${maxTabs} tabs`, 409, codes.QUOTA_EXCEEDED);
    // Profiles may ask for less than the hard cap but never more.
    const profileCap = Math.max(1, Math.min(maxTabs, budget.maxTabs));
    let round = activeRound(owner), fresh = false;
    if (args.newRound && round && round.created < started) {
      const ended = await closeRound(round.id, 'superseded');
      if (ended.failed) throw fail('Close the previous round before opening a new one', 409, codes.ROUND_BUSY);
      round = null;
    }
    if (!round) {
      round = { id: randomUUID(), owner, name: roundLabel(args.name, urls[0]), created: now(), windowId: undefined };
      fresh = true;
    }
    // Round quota is all-or-nothing: a batch must not fill a round only to fail later.
    const roundCap = Math.min(policy.maxTabsPerRound, maxTabs);
    const inRound = active().filter(item => item.owner === owner && item.roundId === round.id).length;
    if (inRound + urls.length > roundCap)
      throw fail(`This round can hold ${roundCap} active tabs; close one or split the batch`, 409, codes.QUOTA_EXCEEDED);
    if (active().length + urls.length > policy.globalTabs)
      throw fail('Close an existing session first', 409, codes.QUOTA_EXCEEDED);
    // The host-wide batch budget is shared by every concurrent open_many call: active tabs of
    // all owners count, and so do slots other batches have claimed. Reading the counters and
    // adding our reservation happen without an await in between, so two calls cannot both
    // claim the same free slot. The owner-scoped budget does the same for the profile's total
    // tab count: existing tabs of this workflow plus seats its other in-flight batches hold
    // must stay inside profileCap. Whatever does not fit is returned as a partial result.
    const seats = ownerReserved.get(owner) || 0;
    const ownedTabs = () => active().filter(item => item.owner === owner).length;
    const ownerRoom = Math.max(0, profileCap - ownedTabs() - seats);
    const hostRoom = Math.max(0, Math.min(maxTabs, manyMaxTabs - active().length - batchReserved));
    const allowance = Math.min(urls.length, ownerRoom, hostRoom);
    batchReserved += allowance;
    if (allowance > 0) ownerReserved.set(owner, seats + allowance);
    let remaining = allowance, exhausted = allowance < urls.length;
    // Every actual open — and only an actual open, quota-skipped items never reach this
    // callback — charges one navigation to the safety token bucket first. The workflow guard,
    // when supplied, runs after the governor and can only add stops.
    //
    // open_many waits for pacing instead of failing on the first missing token: plan §3.5
    // requires a check before every open with a wait when necessary. The deadline covers one
    // full refill of the batch at the profile rate; the 120/minute window still rejects
    // directly because waiting cannot make room inside a full rolling minute. The wait loop
    // re-checks stop-all at the top of every wait iteration.
    const pacingWaitMs = Math.min(
      120_000,
      Math.max(5_000, Math.ceil(urls.length * 60_000 / budget.navigationsPerMinute) + 1_000)
    );
    const cleanup = args.cleanup || 'close_opened';
    const pauseMs = args.batchPauseMs ?? manyDefaultPauseMs;
    const startedAt = now();
    let windowId = round.windowId, next = 0, halt = null, closedByChallenge = 0;
    const created = [], attempts = new Array(urls.length), entries = new Array(urls.length);
    try {
      for (const [wave, size] of rampWaves(args.ramp, concurrency, urls.length).entries()) {
        if (halt || remaining <= 0 || waitAbort()) break;
        if (wave > 0 && pauseMs > 0) await sleep(pauseMs);
        if (halt || remaining <= 0 || waitAbort()) break;
        const pending = [];
        for (let offset = 0; offset < size && next < urls.length; offset++) pending.push(next++);
        await Promise.all(pending.map(async index => {
          const url = urls[index], itemStarted = now();
          let claimed = false, charged = false, chargeId;
          // A claim stays inside batchReserved/ownerReserved until the session exists, so a
          // concurrent batch cannot reuse the slot while the guard or open is in flight.
          const release = () => {
            if (!claimed) return;
            claimed = false;
            batchReserved -= 1;
            const left = (ownerReserved.get(owner) || 1) - 1;
            if (left > 0) ownerReserved.set(owner, left);
            else ownerReserved.delete(owner);
          };
          const skip = reason => {
            release();
            entries[index] = { index, url: redactUrl(url.href), ok: false, skipped: reason, elapsedMs: 0 };
          };
          if (halt) return skip('stopped');
          if (remaining <= 0) {
            exhausted = true;
            return skip('quota');
          }
          // Quota is checked before the guard: an item that will not open must not charge a
          // per-navigation rate limiter.
          if (ownedTabs() + (ownerReserved.get(owner) || 0) > profileCap ||
              active().length + batchReserved > manyMaxTabs) {
            exhausted = true;
            return skip('quota');
          }
          remaining -= 1;
          claimed = true;
          // The safety charge is tracked separately from the workflow guard: once
          // guardNavigation succeeds the token is ours, so any later failure (including the
          // workflow guard throwing) must refund exactly that charge.
          try {
            const grant = await safety.guardNavigation(owner, {
              origin, count: 1, waitMs: pacingWaitMs, signal: waitSignal
            });
            charged = true;
            chargeId = grant.chargeId;
            if (explicitGuard) await explicitGuard({ action: 'open', count: 1 });
          } catch (error) {
            halt = halt || batchHalt('guard', error);
            if (charged) {
              safety.refundNavigation(owner, chargeId);
              charged = false;
            }
          }
          if (halt) {
            if (charged) {
              safety.refundNavigation(owner, chargeId);
              charged = false;
            }
            return skip('stopped');
          }
          // A single open may have spent the room while the guard was waiting. Re-check the
          // shared budgets without an await and drop this claim instead of opening a tab the
          // profile/host cannot hold. The token charged above is returned: no navigation
          // happened, so the window must not count it.
          if (ownedTabs() + (ownerReserved.get(owner) || 0) > profileCap ||
              active().length + batchReserved > manyMaxTabs) {
            exhausted = true;
            if (charged) {
              safety.refundNavigation(owner, chargeId);
              charged = false;
            }
            return skip('quota');
          }
          try {
            const { session } = await openTab({
              owner, round, url, name: fresh ? round.name : url.host,
              keepLiveMode, referrer, windowId, signal: options.signal,
              onChallenge: options.onChallenge, cleanupRemaining: options.cleanupRemaining,
              onSession: item => {
                created.push(item);
                attempts[index] = item;
                release();
              }
            });
            if (Number.isInteger(session.roundWindowId)) windowId = session.roundWindowId;
            entries[index] = { index, id: session.id, url: redactUrl(url.href), ok: true, elapsedMs: now() - itemStarted };
          } catch (error) {
            release();
            if (error.code === codes.CHALLENGE) {
              // A challenge outranks concurrent failures: the abort it triggers can make a
              // sibling open reject with OUTCOME_UNKNOWN first, and that must not mask the
              // whole-batch stop. openTab already notified the caller before its sibling sweep.
              // The sweep closed other tabs of this round; count them so a workflow digest does
              // not treat them as still open.
              closedByChallenge += Number.isInteger(error.closedTabs) ? error.closedTabs : 0;
              notifyChallenge(error, options.onChallenge);
              halt = batchHalt('challenge', error);
            } else halt = halt || batchHalt('open_failed', error);
            entries[index] = {
              index, url: redactUrl(url.href), ok: false,
              ...(attempts[index] ? { id: attempts[index].id } : {}),
              ...redactError(error), elapsedMs: now() - itemStarted
            };
          }
        }));
      }
    } catch (error) {
      halt = halt || batchHalt('guard', error);
    } finally {
      // Give back the slots this call reserved but never handed to an open.
      if (remaining > 0) {
        batchReserved -= remaining;
        const left = (ownerReserved.get(owner) || remaining) - remaining;
        if (left > 0) ownerReserved.set(owner, left);
        else ownerReserved.delete(owner);
        remaining = 0;
      }
    }
    for (let index = 0; index < urls.length; index++)
      if (!entries[index])
        entries[index] = {
          index, url: redactUrl(urls[index].href), ok: false,
          skipped: halt || !exhausted ? 'stopped' : 'quota', elapsedMs: 0
        };
    let cleanupResult = { policy: cleanup, closed: 0, failed: 0 };
    if (halt && cleanup === 'close_opened') {
      // Re-evaluated after the halt: a challenge handler may already have spent most of the
      // run's cleanup budget, and the sweep must not get a fresh one.
      const deadlineMs = typeof options.cleanupRemaining === 'function'
        ? options.cleanupRemaining() : null;
      const outcomes = await mapLimit(created, manyMaxConcurrency, async session => {
        // close_opened only owns agent tabs. A challenged tab has already been handed to the
        // human (mode human), and a closed session has nothing to close; both are skipped.
        if (!['agent', 'opening'].includes(session.mode))
          return { session: session.id, ok: true, skipped: true };
        const attempt = closeSession(session, 'batch-cleanup');
        if (deadlineMs === null) {
          const ok = await attempt;
          return { session: session.id, ok, error: closeErrors.get(session.id) };
        }
        if (deadlineMs <= 0) {
          // Re-check the mode: the handoff/close may have completed while we waited.
          if (!['agent', 'opening'].includes(session.mode))
            return { session: session.id, ok: true, skipped: true };
          return { session: session.id, ok: false, timedOut: true };
        }
        const done = await withDeadline(attempt, deadlineMs);
        if (done.timedOut)
          return !['agent', 'opening'].includes(session.mode)
            ? { session: session.id, ok: true, skipped: true }
            : { session: session.id, ok: false, timedOut: true };
        return { session: session.id, ok: done.value, error: closeErrors.get(session.id) };
      });
      // A cleanup failure keeps the producer's code/hasSecret/details through redactError; a
      // timed-out close has no producer error, so it reports OUTCOME_UNKNOWN instead.
      const failures = outcomes.filter(item => !item.ok).map(item => ({
        session: item.session,
        ...(item.timedOut
          ? redactError({ message: 'close timed out', code: codes.OUTCOME_UNKNOWN })
          : redactError(item.error || { message: 'close failed' }, codes.ACTION_FAILED))
      }));
      cleanupResult = {
        policy: cleanup,
        closed: outcomes.filter(item => item.ok && !item.skipped).length,
        failed: failures.length,
        ...(outcomes.some(item => item.timedOut) ? { timedOut: true } : {}),
        ...(failures.length ? { failures } : {})
      };
    }
    const quotaStopped = exhausted && !halt;
    const opened = entries.filter(item => item.ok).length;
    // `partial` means some work landed and the rest did not. A halt with nothing opened is a
    // whole-call rejection, not a partial result. Quota-exhaustion is the documented PR #8
    // exception: it keeps partial:true even with zero opens so batch callers keep seeing a
    // resumable quota result rather than an error.
    const partial = Boolean(halt) && opened > 0;
    // Name the cap that actually bound the batch: the workflow's profile budget or the
    // host-wide tab cap (the old text always claimed ten even under the safe profile).
    const quotaError = ownerRoom <= hostRoom
      ? `The ${budget.profile} profile allows at most ${profileCap} active tabs for this workflow`
      : `Host batch quota reached: at most ${maxTabs} active tabs`;
    return {
      ok: !halt && !quotaStopped, count: urls.length,
      opened,
      // Sessions actually created by this call, including an open that failed after the record
      // and tab were created. Cleanup counts against these, and peak-tab accounting needs them.
      createdTabs: created.length,
      failed: entries.filter(item => !item.ok && !item.skipped).length,
      skipped: entries.filter(item => item.skipped).length,
      concurrency, elapsedMs: now() - startedAt, roundId: round.id, round: round.name,
      ...(halt ? { stopped: true, ...(partial ? { partial: true } : {}), ...haltFields(halt) } : {}),
      ...(quotaStopped ? {
        stopped: true, partial: true, code: codes.QUOTA_EXCEEDED, error: quotaError
      } : {}),
      ...(halt?.reason === 'challenge' ? { challenge: true } : {}),
      ...(closedByChallenge ? { closedByChallenge } : {}),
      cleanup: cleanupResult, sessions: entries
    };
  };

  return workspace;
}
