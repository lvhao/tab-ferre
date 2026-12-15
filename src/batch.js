import { inputs, selectorActions, validate, validateAction } from './actions.js';
import { fail } from './config.js';
import { codes } from './errors.js';

export const maxSteps = 20;
// Binary deliverables are returned through their own tools so a batch result stays JSON-sized.
const binary = new Set(['screenshot', 'pdf']);
// A loop is a turn-saving device, not a scripting engine: keep one call short enough that a
// partial failure still leaves the agent with useful, token-sized results. Every inner action
// still goes through the normal action path, so high-risk sites keep their humanized pacing.
export const forEachMaxItems = 20;
export const forEachMaxSteps = 10;
export const forEachMaxActions = 100;
const forEachDefaultItems = 10;

const optional = spec => ({ ...spec, optional: true });
const forEachStepSpec = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', minLength: 1, maxLength: 40 },
    args: { type: 'object', additionalProperties: true, optional: true }
  }
};
const forEachProperties = {
  selector: optional({ type: 'string', minLength: 1, maxLength: 2048 }),
  frames: optional({ type: 'string', enum: ['all', 'top'] }),
  role: optional({ type: 'string', minLength: 1, maxLength: 40 }),
  name: optional({ type: 'string', minLength: 1, maxLength: 240 }),
  exact: optional({ type: 'boolean' }),
  skip: optional({ type: 'integer', minimum: 0, maximum: 100 }),
  limit: optional({ type: 'integer', minimum: 1, maximum: forEachMaxItems }),
  steps: { type: 'array', minItems: 1, maxItems: forEachMaxSteps, items: forEachStepSpec }
};

function normalizeStep(step, index, nested = false) {
  if (!step || typeof step !== 'object' || Array.isArray(step) ||
      Object.keys(step).some(key => !['action', 'args'].includes(key)))
    throw fail(`Invalid step ${index + 1}`);
  const { action, args = {} } = step;
  if (action === 'for_each') {
    if (nested) throw fail(`Nested for_each is not supported (step ${index + 1})`);
    return { action, args: normalizeForEach(args, index) };
  }
  if (typeof action !== 'string' || !Object.hasOwn(inputs, action) || binary.has(action))
    throw fail(`Unsupported step ${index + 1}: ${action ?? 'missing action'}`);
  // Sensitive fills are one-at-a-time and must stop on the first failure; a batch step would
  // hide the grant check behind a loop and replay a fill token across iterations.
  if (action === 'secret_fill')
    throw fail(`Unsupported step ${index + 1}: ${action}`, 400, codes.INVALID_ARGS);
  if (nested && selectorActions.has(action) && args && typeof args === 'object' && !Array.isArray(args)) {
    if (args.ref === undefined) {
      // The loop supplies the current item's ref; validate everything else now so a bad
      // inner step fails before the first click instead of half-way through the list.
      validateAction(action, { ...args, ref: 'resolved-at-runtime' });
      return { action, args, injectRef: true };
    }
  }
  validateAction(action, args);
  return { action, args };
}

function normalizeForEach(args, index) {
  validate(forEachProperties, args);
  if (!args.role && !args.name)
    throw fail(`for_each step ${index + 1} requires role or name`);
  const limit = args.limit ?? forEachDefaultItems;
  if (limit * args.steps.length > forEachMaxActions)
    throw fail(`for_each step ${index + 1} is bounded to ${forEachMaxActions} inner actions`);
  return {
    ...args, limit,
    steps: args.steps.map((step, inner) => normalizeStep(step, inner, true))
  };
}

export function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps)
    throw fail(`steps must contain 1-${maxSteps} actions`);
  return steps.map((step, index) => normalizeStep(step, index));
}

const normalizeText = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// `*` is a wildcard, but expanding it into a regex (`.*`) made the pattern backtrack
// exponentially: a name of 240 characters against 40 stars blocked the host for about a
// minute, because the engine explored every way to split the text across adjacent `.*`.
// Walking the star-free chunks left to right never backtracks. `toLowerCase` (not the
// locale-tailored variant) stays closest to the `i` flag it replaces.
function wildcardMatch(value, pattern) {
  const haystack = value.toLowerCase();
  const chunks = pattern.toLowerCase().split('*');
  if (chunks.length === 1) return haystack.includes(chunks[0]);
  let at = haystack.indexOf(chunks[0]);
  if (at < 0) return false;
  at += chunks[0].length;
  for (let index = 1; index < chunks.length - 1; index++) {
    if (!chunks[index]) continue;
    const found = haystack.indexOf(chunks[index], at);
    if (found < 0) return false;
    at = found + chunks[index].length;
  }
  return haystack.indexOf(chunks[chunks.length - 1], at) >= 0;
}

// Mirrors `find`: exact is case-sensitive, a loose match is a case-insensitive substring.
// `*` stays a wildcard so one loop can cover "职位 1" ... "职位 10" without ten calls.
function matchesLocator(node, { role, name, exact }) {
  if (role && normalizeText(node.role).toLocaleLowerCase() !== normalizeText(role).toLocaleLowerCase()) return false;
  if (name !== undefined) {
    const actual = normalizeText(node.name), expected = normalizeText(name);
    if (exact) return actual === expected;
    return wildcardMatch(actual, expected);
  }
  return true;
}

// A confirmation gate is a stop signal, not a successful step: the token must reach the caller
// so it can resend exactly that action, and nothing after it may be dispatched.
function confirmationFailure(result, action, ref) {
  if (result?.status !== 'confirmation_required') return null;
  return {
    action, ref: result.ref ?? ref, code: result.code || codes.NEEDS_CONFIRMATION,
    message: 'High-risk action requires confirmation before dispatch',
    confirmation: result
  };
}

async function runForEach(call, session, args) {
  // for_each needs the whole node list to match items, and it runs right after an action, so
  // it must not inherit the post-action delta default.
  const snapshotArgs = {
    full: true,
    ...(args.selector && { selector: args.selector }),
    ...(args.frames && { frames: args.frames })
  };
  const snapshot = await call('snapshot', session, snapshotArgs);
  const nodes = (snapshot?.nodes || []).filter(node => node && node.ref && matchesLocator(node, args));
  const skip = args.skip || 0;
  const items = nodes.slice(skip, skip + args.limit);
  const collected = [];
  for (const [position, node] of items.entries()) {
    const item = { ref: node.ref, role: node.role, name: normalizeText(node.name) };
    const results = [];
    for (const step of args.steps) {
      const stepArgs = step.injectRef ? { ...step.args, ref: node.ref } : step.args;
      try {
        const result = await call(step.action, session, stepArgs);
        const confirmation = confirmationFailure(result, step.action, node.ref);
        if (confirmation) {
          return {
            ok: false, matched: nodes.length, skipped: skip, completed: collected.length, items: collected,
            failed: { itemIndex: position + 1, item, ...confirmation, error: confirmation.message }
          };
        }
        results.push({ action: step.action, ok: true, result });
      } catch (error) {
        return {
          ok: false, matched: nodes.length, skipped: skip, completed: collected.length, items: collected,
          failed: {
            itemIndex: position + 1, item, action: step.action,
            error: error.message, code: error.code || 'ACTION_FAILED'
          }
        };
      }
    }
    collected.push({ item, results });
  }
  return {
    ok: true, matched: nodes.length, skipped: skip, completed: collected.length, items: collected,
    ...(snapshot?.truncated && { snapshotTruncated: true })
  };
}

// Run a short sequence against one session, stopping at the first failure. Partial results stay
// visible so the agent can decide whether to re-snapshot, retry or hand off.
export async function runSteps(call, session, steps, { snapshot = false } = {}) {
  const normalized = normalizeSteps(steps);
  const results = [];
  for (const [index, step] of normalized.entries()) {
    if (step.action === 'for_each') {
      let outcome;
      try { outcome = await runForEach(call, session, step.args); }
      catch (error) {
        return {
          ok: false, completed: results.length, results,
          failed: { index: index + 1, action: 'for_each', error: error.message, code: error.code || 'ACTION_FAILED' }
        };
      }
      if (!outcome.ok) {
        return {
          ok: false, completed: results.length, results,
          failed: {
            index: index + 1, action: 'for_each',
            error: `Item ${outcome.failed.itemIndex} (${outcome.failed.action}): ${outcome.failed.error}`,
            code: outcome.failed.code, for_each: outcome,
            ...(outcome.failed.ref ? { ref: outcome.failed.ref } : {}),
            ...(outcome.failed.message ? { message: outcome.failed.message } : {}),
            ...(outcome.failed.confirmation ? { confirmation: outcome.failed.confirmation } : {})
          }
        };
      }
      results.push({ action: 'for_each', ok: true, result: outcome });
      continue;
    }
    try {
      const result = await call(step.action, session, step.args);
      const confirmation = confirmationFailure(result, step.action, step.args?.ref);
      if (confirmation) {
        return {
          ok: false, completed: results.length, results,
          failed: { index: index + 1, ...confirmation, error: confirmation.message }
        };
      }
      results.push({ action: step.action, ok: true, result });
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
