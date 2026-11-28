import { inputs, validateAction } from './actions.js';
import { fail } from './config.js';

export const maxSteps = 20;
// Binary deliverables are returned through their own tools so a batch result stays JSON-sized.
const binary = new Set(['screenshot', 'pdf']);

export function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps)
    throw fail(`steps must contain 1-${maxSteps} actions`);
  return steps.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step) ||
        Object.keys(step).some(key => !['action', 'args'].includes(key)))
      throw fail(`Invalid step ${index + 1}`);
    const { action, args = {} } = step;
    if (typeof action !== 'string' || !Object.hasOwn(inputs, action) || binary.has(action))
      throw fail(`Unsupported step ${index + 1}: ${action ?? 'missing action'}`);
    validateAction(action, args);
    return { action, args };
  });
}

// Run a short sequence against one session, stopping at the first failure. Partial results stay
// visible so the agent can decide whether to re-snapshot, retry or hand off.
export async function runSteps(call, session, steps, { snapshot = false } = {}) {
  const normalized = normalizeSteps(steps);
  const results = [];
  for (const [index, step] of normalized.entries()) {
    try {
      results.push({ action: step.action, ok: true, result: await call(step.action, session, step.args) });
    } catch (error) {
      return {
        ok: false, completed: results.length, results,
        failed: { index: index + 1, action: step.action, error: error.message, code: error.code || 'ACTION_FAILED' }
      };
    }
  }
  const outcome = { ok: true, completed: results.length, results };
  if (snapshot) {
    try { outcome.snapshot = await call('snapshot', session, {}); }
    catch (error) { outcome.snapshotError = { error: error.message, code: error.code || 'ACTION_FAILED' }; }
  }
  return outcome;
}
