import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fail, hostSocketPath, protocolVersion, settings } from './config.js';
import { codes } from './errors.js';
import { createFrameDecoder, encodeFrame } from './framing.js';
import { lifecyclePolicy } from './lifecycle.js';

function retrying(once) {
  return async (action, session, args = {}, options = {}) => {
    const deadline = Date.now() + 3500;
    for (;;) {
      try { return await once(action, session, args, options); }
      catch (error) {
        if (action !== 'snapshot' || error.code !== codes.DOCUMENT_LOADING || Date.now() >= deadline) throw error;
        await sleep(150);
      }
    }
  };
}

export function client(owner) {
  const identity = () => owner || settings().cli;
  const timeoutMs = lifecyclePolicy().commandMs + 6000;
  // A synchronous workflow may legitimately run up to its 120s budget; the per-action host
  // timeout is longer only for that action. Async callers get an immediate runId instead.
  const timeoutFor = action => action === 'workflow' ? 150_000 : timeoutMs;
  // `options.protocol` overrides the wire protocol for one call. It exists only for the
  // upgrade path: a 0.3.0 installer must speak protocol 1 to a 0.2.0 host for `maintenance`,
  // which is the single action a released host still accepts. Restricting it here keeps every
  // other action — and every other caller — on the current protocol. 0.4.0 removes this.
  const once = (action, session, args = {}, { protocol } = {}) => new Promise((resolve, reject) => {
    const sent = protocol === undefined ? protocolVersion
      : action === 'maintenance' ? protocol : protocolVersion;
    const socket = connect(hostSocketPath);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    socket.setTimeout(timeoutFor(action), () => finish(fail('Host timed out; inspect the page before retrying', 503, codes.DAEMON_TIMEOUT)));
    socket.on('error', error => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED' || error.code === 'EPIPE')
        finish(fail('Chrome host offline', 503, codes.DAEMON_OFFLINE));
      else finish(fail('Host connection failed; inspect the page before retrying', 503, codes.DAEMON_TIMEOUT));
    });
    socket.on('close', () => finish(fail('Host closed the connection; inspect the page before retrying', 503, codes.OUTCOME_UNKNOWN)));
    socket.on('connect', () => {
      try { socket.write(encodeFrame({ id: randomUUID(), protocol: sent, action, session, args, owner: identity() })); }
      catch (error) { finish(fail(error.message, 503, codes.DAEMON_OFFLINE)); }
    });
    const decode = createFrameDecoder(message => {
      if (message.error) {
        const error = fail(message.error, message.status || 500, message.code || codes.ACTION_FAILED);
        // Structured safety fields (cooldown reason/remaining) ride along with the error.
        if (message.details !== undefined) error.details = message.details;
        // Retry bookkeeping crosses the socket so CLI and MCP callers can tell a safe retry
        // from a possible double action.
        if (typeof message.dispatched === 'boolean') error.dispatched = message.dispatched;
        if (Number.isInteger(message.attempt)) error.attempt = message.attempt;
        if (message.retried === true) error.retried = true;
        finish(error);
      } else finish(null, message.value);
    });
    socket.on('data', chunk => {
      try { decode(chunk); }
      catch (error) { finish(fail(`Invalid host response: ${error.message}`, 502, codes.INTERNAL_ERROR)); }
    });
  });
  return retrying(once);
}
