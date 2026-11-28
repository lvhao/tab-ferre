import { base, fail, settings } from './config.js';
import { lifecyclePolicy } from './lifecycle.js';
import { setTimeout as sleep } from 'node:timers/promises';

export function client(owner) {
  const keys = settings();
  const deadlineMs = lifecyclePolicy().commandMs + 6000;
  async function once(action, session, args) {
    let response;
    try {
      response = await fetch(`${base}/rpc`, { method: 'POST', signal: AbortSignal.timeout(deadlineMs),
        headers: { authorization: `Bearer ${keys.client}`, 'x-tab-ferre-owner': owner || keys.cli, 'content-type': 'application/json' },
        body: JSON.stringify({ action, session, args }) });
    } catch (error) {
      // A status probe has no side effects, so any connection failure means the daemon is not
      // reachable (a daemon that just stopped can leave a stale keep-alive socket behind).
      if (action === 'status' || error.cause?.code === 'ECONNREFUSED')
        throw fail('Daemon offline', 503, 'DAEMON_OFFLINE');
      throw fail(error.name === 'TimeoutError' ? 'Daemon timed out; inspect the page before retrying' : 'Daemon connection failed; inspect the page before retrying', 503, 'DAEMON_TIMEOUT');
    }
    const value = await response.json();
    if (!response.ok) throw fail(value.error, response.status, value.code);
    return value;
  }
  return async (action, session, args = {}) => {
    const deadline = Date.now() + 3500;
    for (;;) {
      try { return await once(action, session, args); }
      catch (error) {
        if (action !== 'snapshot' || error.code !== 'DOCUMENT_LOADING' || Date.now() >= deadline) throw error;
        await sleep(150);
      }
    }
  };
}
