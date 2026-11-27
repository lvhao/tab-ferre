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
      if (error.cause?.code === 'ECONNREFUSED') throw Object.assign(fail('Daemon offline', 503), { code: 'DAEMON_OFFLINE' });
      throw fail(error.name === 'TimeoutError' ? 'Daemon timed out; observe before retrying' : 'Daemon connection failed; observe before retrying', 503);
    }
    const value = await response.json();
    if (!response.ok) throw fail(value.error, response.status);
    return value;
  }
  return async (action, session, args = {}) => {
    const deadline = Date.now() + 3500;
    for (;;) {
      try { return await once(action, session, args); }
      catch (error) {
        if (action !== 'snapshot' || error.message !== 'Document loading; request a fresh snapshot' || Date.now() >= deadline) throw error;
        await sleep(150);
      }
    }
  };
}
