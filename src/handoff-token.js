import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Restore tokens are short-lived capabilities minted when a tab is handed to the person and
// redeemed by `handoff_restore` when they hand it back. They never touch disk: the key is
// process-random, so a daemon restart invalidates every outstanding token by construction.
export const handoffTokenTtlMs = 600_000;
export const handoffTokenVersion = 1;

// The payload is deliberately tiny and closed: an extra or missing key is a forgery, not a
// newer token, so the field list is part of the format.
const payloadFields = ['v', 'sessionId', 'tabId', 'origin', 'snapshotId', 'iat', 'exp'];

export function createHandoffTokens({ key = randomBytes(32), now = Date.now, ttlMs = handoffTokenTtlMs } = {}) {
  if (!Buffer.isBuffer(key) || key.length < 32) throw new Error('Handoff tokens need at least 32 key bytes');
  const encoding = 'base64' + 'url';
  const encode = value => Buffer.from(value).toString(encoding);
  const sign = body => createHmac('sha256', key).update(body).digest();

  function mint({ sessionId, tabId, origin, snapshotId = null, iat = now() }) {
    if (typeof sessionId !== 'string' || !sessionId ||
        !Number.isInteger(tabId) || tabId < 0 || typeof origin !== 'string' || !origin)
      throw new Error('Handoff token needs a session, a tab and an origin');
    const payload = {
      v: handoffTokenVersion, sessionId, tabId, origin,
      snapshotId: typeof snapshotId === 'string' && snapshotId ? snapshotId : null,
      iat, exp: iat + ttlMs
    };
    const body = encode(JSON.stringify(payload));
    return {
      token: `${body}.${encode(sign(body))}`,
      expiresAt: new Date(payload.exp).toISOString(),
      payload
    };
  }

  // Reasons are the only thing a caller may learn from a failed restore; the signature check
  // runs before the payload is parsed so tampering never reaches JSON.parse.
  function verify(token, at = now()) {
    if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false, reason: 'session_mismatch' };
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'session_mismatch' };
    const expected = sign(parts[0]);
    const given = Buffer.from(parts[1], encoding);
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return { ok: false, reason: 'session_mismatch' };
    let payload;
    try {
      payload = JSON.parse(Buffer.from(parts[0], encoding).toString('utf8'));
    } catch {
      return { ok: false, reason: 'session_mismatch' };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).length !== payloadFields.length ||
        !payloadFields.every(field => Object.hasOwn(payload, field)))
      return { ok: false, reason: 'session_mismatch' };
    if (payload.v !== handoffTokenVersion ||
        typeof payload.sessionId !== 'string' || !payload.sessionId ||
        !Number.isInteger(payload.tabId) || payload.tabId < 0 ||
        typeof payload.origin !== 'string' || !payload.origin ||
        !(payload.snapshotId === null || typeof payload.snapshotId === 'string') ||
        !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp))
      return { ok: false, reason: 'session_mismatch' };
    if (payload.exp <= at) return { ok: false, reason: 'expired' };
    return { ok: true, payload };
  }

  return { mint, verify, ttlMs };
}
