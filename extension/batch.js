import { codes, TabError, codeFor } from './errors.js';

export const batchTimeoutMs = 60000;
export const batchBudget = args => Math.min(90000, Math.max(1000, args?.options?.timeoutMs || batchTimeoutMs));
const allowed = new Set(['click', 'wait', 'capture', 'back', 'get', 'read']);
const round = value => Math.round(value * 100) / 100;
const percentile = (values, fraction) => values.length
  ? round(values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)]) : 0;

export function batchTimings(items) {
  const phases = {};
  for (const name of ['click', 'wait', 'extract', 'back', 'jitter', 'pause', 'total']) {
    const values = items.map(item => item.timings[name] || 0);
    phases[name] = {
      count: values.length, totalMs: round(values.reduce((sum, value) => sum + value, 0)),
      p50Ms: percentile(values, .5), p90Ms: percentile(values, .9)
    };
  }
  return phases;
}

export function batchPatterns(steps, options = {}) {
  const patterns = new Set(options.network?.match || []);
  for (const step of steps) {
    const args = step.args || {};
    if (step.action === 'capture') {
      for (const pattern of typeof args.match === 'string' ? [args.match] : args.match || []) patterns.add(pattern);
    } else if (step.action === 'wait' && args.condition === 'network') {
      if (args.match || args.value) patterns.add(args.match || args.value);
      for (const item of args.expect || []) patterns.add(item.match);
    }
  }
  return [...patterns];
}

// No parallel items, speculative click, automatic retries, or recovery navigation. Every step
// must finish before the next begins; failure preserves the in-progress item's partial output.
export async function collectBatch(args, {
  perform, network, pause, signal, check = async () => {},
  now = () => performance.now(), random = Math.random
}) {
  if (!Array.isArray(args.items) || !args.items.length || args.items.length > 50 ||
      !Array.isArray(args.steps) || !args.steps.length || args.steps.length > 12 ||
      args.steps.some(step => !allowed.has(step.action)))
    throw new TabError(codes.INVALID_REQUEST, 'batch requires 1-50 items and 1-12 fixed steps');
  const options = args.options || {}, successes = [], failures = [];
  const started = now();
  const jitter = options.jitterMs || [100, 300];
  const periodic = options.pauseMs || [1500, 2500];
  const pauseEvery = options.pauseEvery ?? 10;
  const duration = pair => pair[0] + random() * (pair[1] - pair[0]);
  let aborted, resultChars = 0;
  for (const [index, source] of args.items.entries()) {
    const item = typeof source === 'string' ? { ref: source } : source;
    const entry = { index, item, results: [], timings: {} };
    const itemStarted = now(), cursor = network?.mark() || 0;
    let action = 'safety', collected = false;
    try {
      signal?.throwIfAborted();
      await check();
      for (const step of args.steps) {
        signal?.throwIfAborted();
        action = step.action;
        const input = { ...step.args };
        if (action === 'click') {
          input.ref ||= item.ref;
          input.humanize = !(input.fast ?? options.fastClick ?? true);
          delete input.fast;
        } else if (action === 'get' && !input.ref && !input.selector && !['title', 'url'].includes(input.kind)) {
          input.ref = item.ref;
        }
        if (['get', 'read'].includes(action)) input.maxChars ??= 4000;
        const stepStarted = now();
        let result;
        try { result = await perform(action, input, { cursor }); }
        finally {
          const phase = ['capture', 'get', 'read'].includes(action) ? 'extract' : action;
          entry.timings[phase] = (entry.timings[phase] || 0) + now() - stepStarted;
        }
        signal?.throwIfAborted();
        resultChars += JSON.stringify(result)?.length || 0;
        if (resultChars > 4_000_000) throw new TabError(codes.RESULT_TOO_LARGE,
          'Batch result limit reached; lower maxChars or capture includeBody=false and continue from completed items');
        entry.results.push({ action, ok: true, result });
      }
      // Observe once more before declaring this item collected, including a late challenge
      // arriving during extraction/back. The background guard also runs during every pause.
      action = 'safety';
      await check();
      signal?.throwIfAborted();
      successes.push(entry);
      collected = true;
      if (index + 1 < args.items.length) {
        action = 'jitter';
        const before = now();
        try { await pause(duration(jitter)); }
        finally { entry.timings.jitter = now() - before; }
        if (pauseEvery && (index + 1) % pauseEvery === 0) {
          action = 'pause';
          const beforePause = now();
          try { await pause(duration(periodic)); }
          finally { entry.timings.pause = now() - beforePause; }
        }
      }
      signal?.throwIfAborted();
      entry.timings.total = now() - itemStarted;
      entry.timings = Object.fromEntries(Object.entries(entry.timings).map(([name, value]) => [name, round(value)]));
    } catch (error) {
      const reason = signal?.aborted ? signal.reason : error;
      entry.timings.total = round(now() - itemStarted);
      const failed = { action, code: codeFor(reason), error: reason?.message || String(reason),
        ...(reason?.type && { type: reason.type }), ...(reason?.detail && { detail: reason.detail }) };
      if (!collected) { entry.failed = failed; failures.push(entry); }
      aborted = collected ? { ...failed, afterItemIndex: index } : failed;
      break;
    }
  }
  return {
    ok: !aborted, completed: successes.length, total: args.items.length,
    successes, failures, ...(aborted && { aborted: true, error: aborted }),
    timing: { wallMs: round(now() - started), phases: batchTimings(successes) }
  };
}
