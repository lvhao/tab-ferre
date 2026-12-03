import { createHash, randomUUID } from 'node:crypto';
import { inputs, newRoundSpec, validate, validateAction, webUrl } from './actions.js';
import { codes, fail } from './errors.js';

const summary = ({ id, origin, name, mode, created, roundId, roundName, roundEnded, closedReason, axAt }) =>
  ({ id, origin, name, mode, created, axAt: axAt || 0,
    roundId: roundId || '', round: roundName || '', roundEnded: Boolean(roundEnded),
    closedReason: closedReason || '' });
const roundText = value => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (/\p{Cc}/u.test(name)) throw fail('Invalid round name', 400, codes.INVALID_REQUEST);
  return name;
};
const roundKey = (owner, roundId) =>
  createHash('sha256').update(owner).update('\0').update(roundId).digest('base64url').slice(0, 22);
const compactNode = ({ ref, role, name, depth, frame }) => ({ ref, role, name, depth, frame });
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
export function createWorkspace({ archive, bridge, policy, now = () => Date.now() }) {
  const busy = new Set(), ending = new Set(), leases = new Map();
  let reaping = false;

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
    busy.add(session.id);
    try {
      await bridge.call(session.id, 'close');
      session.mode = 'closed';
      session.closedReason = reason;
      session.lastUsed = now();
      session.leaseExpired = false;
      session.autoCloseError = undefined;
      archive.log(session, 'auto-close', reason);
      archive.prune();
      return true;
    } catch (error) {
      if (session.autoCloseError !== error.message) archive.log(session, 'auto-close', 'failed');
      session.autoCloseError = error.message;
      return false;
    } finally {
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
      for (const session of members) {
        if (session.mode === 'closed') {
          session.roundEnded = true;
          session.roundEndedAt = now();
          archive.save(session);
          continue;
        }
        if (busy.has(session.id)) { result.failed++; continue; }
        if (session.mode === 'human') {
          try {
            if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
            await bridge.call(session.id, 'ungroup');
            session.roundEnded = true;
            session.roundEndedAt = now();
            archive.log(session, 'round-end', reason);
            result.kept++;
          } catch (error) {
            if (session.roundEndError !== error.message) archive.log(session, 'round-end', 'failed');
            session.roundEndError = error.message;
            result.failed++;
          }
          continue;
        }
        const closed = await closeSession(session, reason);
        if (closed) {
          session.roundEnded = true;
          session.roundEndedAt = now();
          archive.save(session);
          result.closed++;
        } else result.failed++;
      }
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
  // The first tab of a round and a same-origin child share one creation path: quota, the
  // session record, the bridge call and failure bookkeeping stay in one place.
  async function openTab({ owner, round, url, name, keepLive = false, referrer, windowId }) {
    if (active().filter(item => item.owner === owner && item.roundId === round.id).length >= policy.maxTabsPerRound)
      throw fail(`This round already has ${policy.maxTabsPerRound} active tabs; close one or end the round`, 409, codes.QUOTA_EXCEEDED);
    if (active().length >= policy.globalTabs)
      throw fail('Close an existing session first', 409, codes.QUOTA_EXCEEDED);
    const session = {
      id: randomUUID(), origin: url.origin, name,
      roundId: round.id, roundName: round.name, roundWindowId: round.windowId, roundEnded: false,
      owner, mode: 'opening',
      created: now(), lastUsed: now(), leased: leases.has(owner),
      logs: [], ax: null, keepLive: Boolean(keepLive), settings: {}
    };
    archive.save(session);
    try {
      const opened = await bridge.call(session.id, 'open', {
        url: url.href, group: roundKey(owner, round.id), title: round.name,
        window: windowId, ...(referrer ? { referrer } : {}), ...(keepLive ? { keepLive: true } : {})
      });
      if (session.mode === 'opening') session.mode = opened?.mode || 'agent';
      if (opened?.keepLive !== undefined) session.keepLive = Boolean(opened.keepLive);
      if (Number.isInteger(opened?.windowId)) session.roundWindowId = opened.windowId;
      archive.log(session, 'open');
      return session;
    } catch (error) {
      // A definite rejection (any 4xx) closes the record. A timeout or disconnect may still
      // have opened the tab, so keep it "opening" for inventory reconciliation and round-end
      // cleanup.
      if (session.mode === 'opening' && error.status >= 400 && error.status < 500) session.mode = 'closed';
      archive.log(session, 'open', 'failed');
      archive.prune();
      throw error;
    }
  }
  function sessionFor(actor, id) {
    const session = archive.get(id);
    if (!session || session.owner !== actor.owner) throw fail('Unknown session', 404, codes.UNKNOWN_SESSION);
    return session;
  }

  return {
    status,
    heartbeat(owner) {
      leases.set(owner, now());
      return { leased: true };
    },
    list(actor) {
      return sessions()
        .filter(item => item.owner === actor.owner)
        .sort((left, right) => right.created - left.created)
        .map(summary);
    },
    inspect(actor, id, args = {}) {
      const session = sessionFor(actor, id);
      session.lastUsed = now();
      archive.save(session);
      const sections = Array.isArray(args.sections) ? new Set(args.sections) : null;
      const include = name => !sections || sections.has(name);
      return {
        ...summary(session),
        ...(include('logs') ? { logs: session.logs } : {}),
        ...(include('ax') ? { ax: session.ax } : {}),
        keepLive: session.keepLive || false,
        settings: session.settings || {},
        ...(include('console') ? { console: session.console || [] } : {}),
        ...(include('errors') ? { errors: session.errors || [] } : {})
      };
    },
    async open(owner, args, started) {
      validate({
        url: inputs.navigate.url,
        name: { type: 'string', maxLength: 24, optional: true },
        new_round: { ...newRoundSpec, optional: true }
      }, args);
      const url = webUrl(args.url);
      if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
      let round = activeRound(owner), fresh = false;
      // A concurrent sibling that started before this round existed joins it; a later request
      // that explicitly starts a new round supersedes it.
      if (args.new_round && round && round.created < started) {
        const ended = await closeRound(round.id, 'superseded');
        if (ended.failed) throw fail('Close the previous round before opening a new one', 409, codes.ROUND_BUSY);
        round = null;
      }
      if (!round) {
        round = { id: randomUUID(), owner, name: roundText(args.name) || url.host, created: now(), windowId: undefined };
        fresh = true;
      }
      return summary(await openTab({
        owner, round, url, name: fresh ? round.name : url.host, windowId: round.windowId
      }));
    },
    async endRound(owner, args = {}) {
      validate({}, args);
      const rounds = liveRounds(owner);
      if (!rounds.length) return { closed: 0, kept: 0, failed: 0 };
      if (!bridge.ws) throw fail('Extension offline', 503, codes.EXTENSION_OFFLINE);
      const totals = { closed: 0, kept: 0, failed: 0 };
      for (const round of rounds) {
        const result = await closeRound(round.id, 'round-end');
        totals.closed += result.closed;
        totals.kept += result.kept;
        totals.failed += result.failed;
      }
      return totals;
    },
    async release(owner) {
      leases.delete(owner);
      const result = await endOwned(owner, 'released');
      return { closed: result.closed, failed: result.failed };
    },
    async perform(actor, id, action, args) {
      const session = sessionFor(actor, id);
      session.lastUsed = now();
      if (!Object.hasOwn(inputs, action))
        throw fail('Action not allowed', 403, codes.FORBIDDEN);
      // The raw-URL flag is internal only: it is a module-private symbol set by this process
      // for a workflow call, never decoded from client JSON, so an external caller cannot
      // request raw tokens. Object.hasOwn avoids inherited or truthy lookalikes.
      const internal = Boolean(args && typeof args === 'object' && Object.hasOwn(args, internalRaw));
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
      if (session.mode === 'closed')
        throw fail('Session is closed; open a new tab', 404, codes.NO_SUCH_TAB);
      if (session.mode === 'opening')
        throw fail('Session is still opening; inspect it before retrying', 409, codes.DOCUMENT_LOADING);
      if (session.mode !== 'agent') {
        if (action === 'handoff' && session.mode === 'human') return { mode: 'human' };
        throw fail('The user has control; wait for them to click “交还 Agent” in the page dock, then take a fresh snapshot',
          409, codes.HUMAN_CONTROL);
      }
      if (busy.has(id) && action !== 'handoff')
        throw fail('Session is busy; retry after observing it', 409, codes.TAB_BUSY);
      const exclusive = action !== 'handoff';
      if (exclusive) busy.add(id);
      try {
        let result = await bridge.call(id, action, args);
        if (action === 'click' && args.new_tab) {
          const target = webUrl(result.newTabUrl);
          if (target.origin !== session.origin) throw fail('New-tab link leaves the session origin', 409, codes.ORIGIN_MISMATCH);
          const roundId = session.roundEnded ? randomUUID() : (session.roundId || randomUUID());
          const roundName = session.roundEnded ? target.host : (session.roundName || target.host);
          const child = await openTab({
            owner: session.owner,
            round: { id: roundId, name: roundName, windowId: session.roundWindowId },
            url: target,
            name: target.host,
            keepLive: Boolean(session.keepLive),
            referrer: result.referrer,
            windowId: session.roundWindowId
          });
          result.newTab = summary(child);
        }
        if (['handoff', 'close'].includes(action) && result?.mode) session.mode = result.mode;
        if (action === 'snapshot') {
          const snapshotId = randomUUID();
          const full = { ...result, snapshotId };
          const previous = session.ax;
          session.ax = full;
          session.axAt = now();
          if (args.since) {
            result = previous?.snapshotId === args.since && previous.document === full.document
              ? snapshotDelta(previous, full, snapshotId)
              : { ...full, sinceStale: true };
          } else result = full;
        }
        if (action === 'keep_live') session.keepLive = Boolean(result.keepLive);
        if (action === 'extract') {
          const raws = takeRawHrefs(result);
          if (raws) rawStore.set(result, raws);
        }
        if (action === 'set') session.settings = { ...(session.settings || {}), ...(result.settings || {}) };
        if (action === 'console') session.console = args.clear ? [] : (result.console || []);
        if (action === 'errors') session.errors = args.clear ? [] : (result.errors || []);
        archive.log(session, action);
        if (session.mode === 'closed') archive.prune();
        return result;
      } catch (error) {
        archive.log(session, action, 'failed');
        throw error;
      } finally {
        if (exclusive) busy.delete(id);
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
        if (!session || session.mode === 'closed' || !['agent', 'human', 'closed'].includes(event.mode)) return;
        session.mode = event.mode;
        // The extension only reports this when Chrome removed the tab; host-initiated closes
        // record their own reason in closeSession.
        if (session.mode === 'closed' && !session.closedReason) session.closedReason = 'external';
        archive.log(session, 'control', event.mode);
        archive.prune();
      }
    },
    async sweep() {
      if (reaping) return;
      reaping = true;
      try {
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
}
