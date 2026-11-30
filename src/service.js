import { chromeWaitMs, launchChrome, waitForHost } from './browser.js';
import { codes, fail } from './errors.js';

// The native host is Chrome-owned, so an offline socket can only be fixed by starting Chrome.
// `open` is the one command that legitimately does that; every other command reports the state.
export async function ensureSocketHost(call, {
  launch = launchChrome, wait = waitForHost, timeoutMs = chromeWaitMs()
} = {}) {
  let status;
  try { status = await call('status'); }
  catch (error) { if (error.code !== codes.DAEMON_OFFLINE) throw error; }
  if (status?.extension) return { ...status, launched: false };
  // The host exists only while Chrome is running. If it answered but the extension is offline,
  // launching Chrome again would just focus an existing window and hide the real problem.
  if (status) return { ...(await wait(call, { timeoutMs })), launched: false };
  const started = Date.now();
  await launch();
  status = await wait(call, { timeoutMs });
  return { ...status, launched: true, waitedMs: Date.now() - started };
}

export function onDemand(call) {
  return async (action, session, args) => {
    const decorate = (value, host) => value && typeof value === 'object' && !Array.isArray(value)
      ? { ...value, launchedChrome: host.launched, ...(host.waitedMs ? { waitedMs: host.waitedMs } : {}) }
      : value;
    try {
      return await call(action, session, args);
    } catch (error) {
      if (action !== 'open' || (error.code !== codes.DAEMON_OFFLINE && error.code !== codes.EXTENSION_OFFLINE)) {
        if (error.code === codes.DAEMON_OFFLINE)
          throw fail('Chrome is not running; run `tab-ferre open URL` to start it', 503, codes.CHROME_OFFLINE);
        throw error;
      }
      // Offline host: start Chrome. Host up but extension reconnecting: wait without a relaunch.
      const host = await ensureSocketHost(call);
      return decorate(await call(action, session, args), host);
    }
  };
}
