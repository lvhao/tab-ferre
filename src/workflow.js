// C5 workflow: a bounded, declarative pipeline built only from the existing capability
// primitives. The DSL has no expressions and no site constants: steps can name fixed actions,
// pass literal arguments and reference `$name` values produced by earlier `as` steps. Hard
// limits (steps, rows, batches, time, tabs, navigations, per-step timeout) are validated before
// execution and re-checked on every step, so a stalled or abusive definition ends in partial
// results with a digest rather than an unbounded run.

import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { webUrl } from './actions.js';
import { home } from './config.js';
import { codes, fail } from './errors.js';
import { manyMaxTabs, rampWaves } from './many.js';
import { REDACTED, redactDeep, redactError, redactMaxDepth, redactText, redactUrl, sensitiveKey } from './redact.js';
import { rawHrefsOf } from './workspace.js';
import { profileOf } from './safety.js';

// Raw detail URLs live only in this module-private WeakMap, never in a digest or artifact.
const rawStore = new WeakMap();

export const maxSteps = 32;
export const maxRows = 100;
export const maxBatch = manyMaxTabs;
export const maxDetails = 50;
export const maxNavigations = maxDetails + maxSteps;
export const minBudgetMs = 1000;
export const maxBudgetMs = 120_000;
export const defaultBudgetMs = 90_000;
// Cleanup after a challenge/cancel is bounded so a close queued behind an in-flight open
// cannot stretch the run past the 2s challenge bound. 1.8s leaves scheduling headroom.
export const cleanupDeadlineMs = 1800;
export const maxStepTimeoutMs = 30_000;
export const maxPauseMs = 10_000;
export const maxScrollPx = 4000;
export const maxSnippetChars = 1200;
export const runRetentionMs = 7 * 24 * 60 * 60 * 1000;
export const runsDirName = 'runs';
// Completed runs keep their digest in memory only while they are recent. A digest is bounded
// (50 detail rows ≈ 75 KB), so 20 entries cap the retained window near 1.5 MB; an older run is
// dropped from `active` and `status()` reads its artifact back from disk instead.
export const retainedRunLimit = 20;

const optional = spec => ({ ...spec, optional: true });
const boundedInt = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const selector = { type: 'string', minLength: 1, maxLength: 2048 };
const variable = { type: 'string', pattern: '^\\$[A-Za-z][A-Za-z0-9_-]{0,39}$' };
const namePattern = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const fieldNamePattern = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;
const reservedFieldNames = new Set(['index', 'missing', 'valid', 'rawHrefs', '__proto__', 'constructor', 'prototype']);
const extractField = {
  type: 'object', additionalProperties: false, required: ['selector', 'kind'],
  properties: {
    selector,
    kind: { type: 'string', enum: ['text', 'attr'] },
    attribute: { type: 'string', enum: ['href', 'src', 'alt', 'title', 'aria-label'] },
    maxChars: boundedInt(1, 10000)
  }
};
const extractFields = {
  type: 'object', minProperties: 1, maxProperties: 10,
  additionalProperties: extractField
};
const readOptions = {
  type: 'object', additionalProperties: false,
  properties: { maxChars: optional(boundedInt(1, 100000)), includeText: optional({ type: 'boolean' }) }
};
const literal = { type: 'string', minLength: 1, maxLength: 2048 };

const spec = {
  type: 'object', additionalProperties: false, required: ['type'],
  properties: {
    type: { type: 'string', enum: ['open','scroll','extract','open_batch','read_batch','close_batch','pause','assert'] },
    timeoutMs: optional(boundedInt(1, maxStepTimeoutMs)),
    as: optional({ type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,39}$' }),
    url: optional(literal), name: optional({ type: 'string', minLength: 1, maxLength: 24 }),
    session: optional(variable), dy: optional(boundedInt(-maxScrollPx, maxScrollPx)),
    dx: optional(boundedInt(-maxScrollPx, maxScrollPx)), waitMs: optional(boundedInt(0, maxPauseMs)),
    ms: optional(boundedInt(1, maxPauseMs)),
    root: optional(selector), limit: optional(boundedInt(1, maxRows)),
    frames: optional({ type: 'string', enum: ['all', 'top'] }), fields: optional(extractFields),
    required: optional({ type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 40 } }),
    append: optional({ type: 'boolean' }), dedupeBy: optional({ type: 'string', minLength: 1, maxLength: 40 }),
    urls: optional({ type: 'array', minItems: 1, maxItems: maxBatch, items: literal }),
    from: optional(variable), field: optional({ type: 'string', minLength: 1, maxLength: 40 }),
    sessions: optional({ type: 'array', minItems: 1, maxItems: maxBatch, items: variable }),
    concurrency: optional(boundedInt(1, maxBatch)), batchSize: optional(boundedInt(1, maxBatch)),
    referrer: optional(literal), keepLive: optional({ type: 'boolean' }),
    noRound: optional({ type: 'boolean' }), read: optional(readOptions),
    ramp: optional({ type: 'array', minItems: 1, maxItems: maxBatch, items: boundedInt(1, maxBatch) }),
    batchPauseMs: optional(boundedInt(0, 10_000)),
    atLeast: optional(boundedInt(1, maxDetails))
  }
};
export const workflowProperties = {
  name: { type: 'string', minLength: 1, maxLength: 24 },
  budgetMs: optional(boundedInt(minBudgetMs, maxBudgetMs)),
  safety: optional({
    type: 'object', additionalProperties: false,
    properties: {
      profile: { type: 'string', enum: ['safe', 'balanced', 'fast'] },
      allowFast: optional({ type: 'boolean' })
    },
    required: ['profile']
  }),
  steps: { type: 'array', minItems: 1, maxItems: maxSteps, items: spec },
  maxChars: optional(boundedInt(1, 100000)),
  async: optional({ type: 'boolean' })
};

const present = (value, key) => Object.hasOwn(value, key) && value[key] !== undefined;
const isVariable = value => typeof value === 'string' && /^\$[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(value);
const isName = value => typeof value === 'string' && namePattern.test(value);
const isRoundName = value => {
  if (typeof value !== 'string') return false;
  const name = value.trim();
  return name.length >= 1 && name.length <= 24 && !/\p{Cc}/u.test(name);
};
const isField = value => typeof value === 'string' && fieldNamePattern.test(value) && !reservedFieldNames.has(value);
const failStep = (index, message) => fail(`Workflow step ${index + 1}: ${message}`, 400, codes.INVALID_REQUEST);

// Validate the full definition once, before a tab opens: type-specific required/forbidden keys,
// variable references, field tables and per-step sizes. Unknown keys are rejected here, which
// keeps a workflow from smuggling an action or expression through an ignored field.
export function normalizeWorkflow(args, { safety } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw fail('Workflow arguments must be an object', 400, codes.INVALID_REQUEST);
  const unknown = Object.keys(args).filter(key => !Object.hasOwn(workflowProperties, key));
  if (unknown.length) throw fail(`Unexpected workflow argument: ${unknown[0]}`, 400, codes.INVALID_REQUEST);
  const { name, steps } = args;
  // The definition name titles the workflow round for every open step. It is a user-facing
  // round name, not a DSL identifier: any non-control characters are allowed, capped at 24.
  if (!isRoundName(name)) throw fail('Invalid workflow name (1-24 characters)', 400, codes.INVALID_REQUEST);
  const workflowName = name.trim();
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps)
    throw fail(`steps must contain 1-${maxSteps} actions`, 400, codes.INVALID_REQUEST);
  const budgetMs = args.budgetMs ?? defaultBudgetMs;
  if (!Number.isInteger(budgetMs) || budgetMs < minBudgetMs || budgetMs > maxBudgetMs)
    throw fail(`budgetMs must be ${minBudgetMs}-${maxBudgetMs}`, 400, codes.INVALID_REQUEST);
  const profile = args.safety?.profile || 'safe';
  if (!['safe', 'balanced', 'fast'].includes(profile))
    throw fail('Unknown safety profile', 400, codes.INVALID_REQUEST);
  if (profile === 'fast' && args.safety?.allowFast !== true)
    throw fail('The fast profile requires allowFast:true and explicit human approval', 400, codes.INVALID_REQUEST);
  if (safety) profileOf(profile, { allowFast: args.safety?.allowFast === true });
  const maxChars = args.maxChars ?? maxSnippetChars;
  if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 100000)
    throw fail('Invalid maxChars', 400, codes.INVALID_REQUEST);
  const variables = new Set();
  let detailBudget = 0, navigationBudget = 0, origin = null;
  const noteOrigin = (value, index) => {
    const parsed = webUrl(value);
    if (!origin) origin = parsed.origin;
    else if (parsed.origin !== origin) throw failStep(index, 'all workflow URLs must share one origin');
    return parsed;
  };
  const normalized = steps.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step))
      throw failStep(index, 'invalid step');
    const type = step.type;
    const allowed = new Set(['type', 'timeoutMs', 'as']);
    const need = [];
    if (type === 'open') { allowed.add('url'); allowed.add('name'); need.push('url'); }
    else if (type === 'scroll') {
      allowed.add('session'); allowed.add('dy'); allowed.add('dx'); allowed.add('waitMs'); need.push('session');
    } else if (type === 'extract') {
      allowed.add('session'); allowed.add('root'); allowed.add('limit'); allowed.add('frames');
      allowed.add('fields'); allowed.add('required'); allowed.add('append'); allowed.add('dedupeBy');
      need.push('session', 'root', 'fields');
    } else if (type === 'open_batch') {
      allowed.add('from'); allowed.add('field'); allowed.add('urls'); allowed.add('batchSize');
      allowed.add('concurrency'); allowed.add('ramp'); allowed.add('referrer'); allowed.add('keepLive');
      allowed.add('batchPauseMs'); allowed.add('noRound'); allowed.add('read');
      if (!present(step, 'from') && !present(step, 'urls')) throw failStep(index, 'open_batch requires from or urls');
      if (present(step, 'from') && present(step, 'urls')) throw failStep(index, 'open_batch accepts from or urls, not both');
    } else if (type === 'read_batch' || type === 'close_batch') {
      allowed.add('sessions'); allowed.add('from'); allowed.add('field'); allowed.add('concurrency'); allowed.add('read');
      if (!present(step, 'sessions') && !present(step, 'from')) throw failStep(index, `${type} requires sessions or from`);
      if (present(step, 'sessions') && present(step, 'from')) throw failStep(index, `${type} accepts sessions or from, not both`);
    } else if (type === 'pause') { allowed.add('ms'); need.push('ms'); }
    else if (type === 'assert') { allowed.add('from'); allowed.add('atLeast'); need.push('from', 'atLeast'); }
    else throw failStep(index, `unsupported type ${String(type)}`);
    const extra = Object.keys(step).filter(key => !allowed.has(key));
    if (extra.length) throw failStep(index, `unexpected ${extra[0]}`);
    for (const key of need) if (!present(step, key)) throw failStep(index, `${type} requires ${key}`);
    if (present(step, 'as') && !isName(step.as)) throw failStep(index, 'invalid as name');
    if (type === 'open' && present(step, 'name') && !isRoundName(step.name))
      throw failStep(index, 'name must be 1-24 characters');
    const usesVariable = value => {
      if (!isVariable(value)) return false;
      if (!variables.has(value.slice(1))) throw failStep(index, `unknown variable ${value}`);
      return true;
    };
    for (const key of ['session', 'from'])
      if (present(step, key) && !usesVariable(step[key])) throw failStep(index, `${key} must be a $name reference`);
    if (present(step, 'sessions') &&
        (!Array.isArray(step.sessions) || step.sessions.length > maxBatch || step.sessions.some(value => !usesVariable(value))))
      throw failStep(index, 'sessions must be 1-10 $name references');
    if (present(step, 'urls') &&
        (!Array.isArray(step.urls) || step.urls.length > maxBatch || step.urls.some(value => typeof value !== 'string')))
      throw failStep(index, 'urls must be 1-10 literals');
    if (present(step, 'field') && !isField(step.field)) throw failStep(index, 'invalid field name');
    if (present(step, 'dedupeBy') && !isField(step.dedupeBy)) throw failStep(index, 'invalid dedupeBy field');
    if (present(step, 'root') && (typeof step.root !== 'string' || !step.root.trim() || step.root.length > 2048))
      throw failStep(index, 'invalid root');
    if (present(step, 'referrer') && (typeof step.referrer !== 'string' || step.referrer.length > 2048))
      throw failStep(index, 'invalid referrer');
    if (present(step, 'fields')) {
      const entries = Object.entries(step.fields);
      if (!step.fields || typeof step.fields !== 'object' || Array.isArray(step.fields) ||
          entries.length < 1 || entries.length > 10) throw failStep(index, 'fields must contain 1-10 fields');
      for (const [fieldName, field] of entries) {
        if (!isField(fieldName)) throw failStep(index, `invalid field name ${fieldName}`);
        if (!field || typeof field !== 'object' || typeof field.selector !== 'string' ||
            !field.selector.trim() || field.selector.length > 2048 ||
            !['text', 'attr'].includes(field.kind) ||
            (field.kind === 'attr' && field.attribute === undefined) ||
            (field.kind === 'text' && field.attribute !== undefined) ||
            (field.maxChars !== undefined && (!Number.isInteger(field.maxChars) || field.maxChars < 1 || field.maxChars > 10000)))
          throw failStep(index, `invalid field ${fieldName}`);
      }
      if (present(step, 'required') &&
          (!Array.isArray(step.required) || step.required.length > 10 ||
           step.required.some(field => !Object.hasOwn(step.fields, field))))
        throw failStep(index, 'invalid required fields');
    }
    for (const key of ['limit', 'batchSize', 'concurrency', 'ms', 'waitMs', 'dy', 'dx', 'atLeast', 'batchPauseMs', 'timeoutMs']) {
      if (present(step, key) && !Number.isInteger(step[key])) throw failStep(index, `invalid ${key}`);
    }
    if (present(step, 'ms') && (step.ms < 1 || step.ms > maxPauseMs)) throw failStep(index, 'ms is bounded to 10000');
    if (present(step, 'waitMs') && (step.waitMs < 0 || step.waitMs > maxPauseMs)) throw failStep(index, 'waitMs is bounded to 10000');
    if ((present(step, 'dy') && Math.abs(step.dy) > maxScrollPx) || (present(step, 'dx') && Math.abs(step.dx) > maxScrollPx))
      throw failStep(index, 'scroll distance is bounded to 4000px');
    if (present(step, 'atLeast') && (step.atLeast < 1 || step.atLeast > maxDetails)) throw failStep(index, 'atLeast is out of range');
    if (present(step, 'timeoutMs') && (step.timeoutMs < 1 || step.timeoutMs > maxStepTimeoutMs))
      throw failStep(index, 'timeoutMs is out of range');
    if (present(step, 'batchSize') && (step.batchSize < 1 || step.batchSize > maxBatch))
      throw failStep(index, 'batchSize is bounded to 10');
    if (present(step, 'concurrency') && (step.concurrency < 1 || step.concurrency > maxBatch))
      throw failStep(index, 'concurrency is bounded to 10');
    if (present(step, 'batchPauseMs') && (step.batchPauseMs < 0 || step.batchPauseMs > 10000))
      throw failStep(index, 'batchPauseMs is out of range');
    if (present(step, 'limit') && (step.limit < 1 || step.limit > maxRows)) throw failStep(index, 'limit is out of range');
    if (present(step, 'ramp') && (!Array.isArray(step.ramp) || step.ramp.length > maxBatch ||
        step.ramp.some(value => !Number.isInteger(value) || value < 1 || value > maxBatch)))
      throw failStep(index, 'invalid ramp');
    if (present(step, 'read') && (!step.read || typeof step.read !== 'object' || Array.isArray(step.read) ||
        Object.keys(step.read).some(key => !['maxChars', 'includeText', 'concurrency'].includes(key)) ||
        (present(step.read, 'maxChars') && (!Number.isInteger(step.read.maxChars) || step.read.maxChars < 1 || step.read.maxChars > 100000)) ||
        (present(step.read, 'concurrency') && (!Number.isInteger(step.read.concurrency) || step.read.concurrency < 1 || step.read.concurrency > maxBatch)) ||
        (present(step.read, 'includeText') && typeof step.read.includeText !== 'boolean')))
      throw failStep(index, 'invalid read options');
    if (type === 'open' && (typeof step.url !== 'string' || step.url.length < 1 || step.url.length > 2048))
      throw failStep(index, 'invalid url');
    if (type === 'open') noteOrigin(step.url, index);
    if (present(step, 'referrer')) {
      const referrer = webUrl(step.referrer);
      if (origin && referrer.origin !== origin) throw failStep(index, 'the referrer must share the workflow origin');
      if (!origin) origin = referrer.origin;
    }
    if (present(step, 'urls')) for (const value of step.urls) noteOrigin(value, index);
    if (type === 'open') navigationBudget += 1;
    if (type === 'open_batch') {
      detailBudget += maxBatch;
      navigationBudget += maxBatch;
      if (detailBudget > maxDetails) throw failStep(index, `at most ${maxDetails} detail navigations are allowed`);
    }
    if (navigationBudget > maxNavigations) throw failStep(index, `at most ${maxNavigations} navigations are allowed`);
    if (present(step, 'as')) variables.add(step.as);
    return step;
  });
  return {
    name: workflowName, steps: normalized, budgetMs, profile, allowFast: args.safety?.allowFast === true,
    maxChars, origin, async: args.async === true
  };
}

const summaryOf = result => {
  if (Array.isArray(result?.rows)) return {
    ok: result.ok !== false, count: result.count ?? result.rows.length,
    rows: result.rows.length, truncated: Boolean(result.truncated)
  };
  if (Array.isArray(result?.sessions)) return {
    ok: result.ok !== false, opened: result.opened ?? result.sessions.filter(item => item.ok).length,
    failed: result.failed ?? 0, skipped: result.skipped ?? 0, partial: Boolean(result.partial || result.stopped)
  };
  if (Array.isArray(result?.results)) return {
    ok: result.ok !== false, count: result.count ?? result.results.length,
    failed: result.failed ?? result.results.filter(item => !item.ok && !item.skipped).length,
    skipped: result.skipped ?? 0, partial: Boolean(result.partial || result.stopped)
  };
  if (result && typeof result === 'object') return {
    ok: result.ok !== false, ...(present(result, 'closed') ? { closed: result.closed } : {}),
    ...(present(result, 'count') ? { count: result.count } : {})
  };
  return { ok: true };
};

// Every credential rule lives in ./redact.js. This module only decides which field is a
// protocol field (`code`, `hasSecret`, counts, `ok`/`partial`) and which is opaque data
// (`details`, cards, read bodies), so the same key list serves the digest, the artifact and
// the batch surfaces.
const countFor = result => {
  if (typeof result === 'string') return 1;
  if (!result || typeof result !== 'object') return 0;
  if (Array.isArray(result.rows)) return result.count ?? result.rows.length;
  if (Array.isArray(result.sessions)) return result.count ?? result.sessions.length;
  if (Array.isArray(result.results)) return result.results.filter(item => item.ok).length;
  if (typeof result.closed === 'number') return result.closed;
  if (typeof result.count === 'number') return result.count;
  if (typeof result.waitedMs === 'number') return 1;
  return 0;
};
const phaseOf = (name, type, timing, result, { navigations = 0, errors = [], concurrency } = {}) => ({
  name, type, startedAt: new Date(timing.at).toISOString(),
  durationMs: Math.max(0, timing.now() - timing.at),
  ...summaryOf(result), count: countFor(result), navigations,
  // Batch steps report the parallel lane count they actually used; a single action is 1.
  concurrency: Number.isInteger(concurrency)
    ? concurrency
    : Number.isInteger(result?.concurrency) ? result.concurrency : 1,
  errors: errors.slice(0, 3), peakTabs: timing.tabs()
});
const dedupe = (rows, field, extract = row => row) => {
  if (!field) return rows;
  const seen = new Set();
  return rows.filter(row => {
    const value = extract(row)?.[field];
    if (typeof value !== 'string') return true;
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
};
const snippet = (text, maxChars) => typeof text === 'string'
  ? (text.length > maxChars ? `${text.slice(0, maxChars)}…` : text) : '';

// The surface adapters below decide only *which* field is protocol data and which is opaque.
// Protocol fields (`code`, `hasSecret`, `ok`, counts, session ids) keep their value; opaque
// fields (`details`, cards, read bodies, URLs) go through the shared primitives. This is why
// the artifact is not a single `redactDeep`: `code` means a machine error code in an envelope
// and an OAuth code inside `details`, and only the schema can tell them apart.
//
// `project` walks one object against a field table; a key missing from the table falls back to
// data-mode, so a field added later cannot leak by default. The fallback still applies the
// key-based rule first: `redactDeep` only sees the value, so a `token`/`access_token`/`code`
// produced as an extract field would otherwise keep its text.
//
// Lookup uses `Object.hasOwn` because `table[key]` also finds `Object.prototype` members
// (`toString`, `valueOf`, `constructor`, `__proto__`) and would call them as handlers. The
// copy defines every key as an own property: assigning `copy['__proto__'] = value` would
// change the prototype instead of copying the field.
const keep = value => value;
const keepFields = keys => Object.fromEntries(keys.map(key => [key, keep]));
const bounded = value => redactText(value ?? '').slice(0, 500);
// Redact first, then re-bound to the input length: `redacted` may be longer than the text it
// replaced, and an already-bounded body must not grow past its budget. The schema for
// `read.text`/`read.url` is a string: a non-string value is a malformed old artifact, and
// data-mode is not safe here because `redactDeep` only redacts sensitive keys, so a bare
// high-entropy value under `{nested: ...}` would survive. Fail the whole value closed instead
// (`null`/`undefined` keep their missing semantics).
const failClosed = value => value == null ? value : REDACTED;
const body = text => {
  if (typeof text !== 'string') return failClosed(text);
  const redacted = redactText(text);
  return redacted.length > text.length ? redacted.slice(0, text.length) : redacted;
};
// Every schema adapter carries a depth and a `seen` set, mirroring `redactDeep`'s 12-layer
// cap. A chain of nested schema objects (`read.read…`) that exceeds `redactMaxDepth` fails
// closed to `REDACTED` instead of returning the original subtree or overflowing the stack.
// `seen` adds on entry and deletes before returning (like `walk` in redact.js), so the same
// object appearing twice in sibling positions stays legal and only a true cycle is redacted.
// Each schema root object (the artifact, and every item of `reads`/`steps`/`errors`/
// `sessions`/…) starts again at depth 0, so a valid item is never penalised for how deeply
// the artifact around it nests. Only object-to-object hops inside a schema add a layer.
//
// `depth` is the layer the current object sits on, matching `walk`'s meaning: its field
// values sit on `depth + 1`, so at `depth === redactMaxDepth` every field (including `ok`
// and other protocol fields) fails closed exactly as `redactDeep` does for the same shape.
const project = (value, table, depth = 0, seen = new WeakSet()) => {
  if (depth > redactMaxDepth) return REDACTED;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return redactDeep(value);
  if (seen.has(value)) return REDACTED;
  seen.add(value);
  try {
    const copy = {};
    const fieldDepth = depth + 1;
    for (const [key, item] of Object.entries(value)) {
      // Raw hrefs never leave the workflow: `redactDeep` drops them, and this adapter must not
      // resurrect them through the unknown-field fallback on an old artifact.
      if (key === 'rawHrefs' || key === '_raws') continue;
      let next;
      if (fieldDepth > redactMaxDepth) next = REDACTED;
      else if (Object.hasOwn(table, key)) next = table[key](item, depth, seen);
      else if (sensitiveKey(key)) next = item == null ? item : REDACTED;
      else next = redactDeep(item);
      Object.defineProperty(copy, key, { value: next, enumerable: true, writable: true, configurable: true });
    }
    return copy;
  } finally {
    seen.delete(value);
  }
};

// Array items are schema roots: each starts at depth 0 and shares the cycle set. A non-array
// value is malformed and falls back to data-mode, which keeps its own 12-layer cap.
const arrayOf = adapter => (value, depth, seen) => Array.isArray(value)
  ? value.map(item => adapter(item, 0, seen))
  : redactDeep(value);
// A nested single object is one schema hop deeper.
const nested = adapter => (value, depth, seen) => adapter(value, depth + 1, seen);

// Cards and extract rows: `index`/`missing`/`valid` are structure; every other field is data.
const rowTable = { index: keep, missing: keep, valid: keep };
const redactRow = (row, depth = 0, seen = new WeakSet()) => project(row, rowTable, depth, seen);

// A read item (`read_many.results[]`, a batch session, or its nested `read`): title/url/text
// are page data, code/hasSecret/ok are protocol. `url`/`text` are strings by schema; a
// malformed non-string value fails closed as a whole instead of being guessed as data.
const readTable = {
  title: value => redactText(value ?? ''),
  url: value => typeof value === 'string' ? redactUrl(value) : failClosed(value),
  text: body, snippet: value => redactText(value ?? ''), error: bounded,
  read: (value, depth, seen) => redactReadItem(value, depth + 1, seen),
  ...keepFields(['code', 'hasSecret', 'ok', 'skipped', 'index', 'session', 'id', 'elapsedMs',
    'readyState', 'truncated', 'closed'])
};
function redactReadItem(item, depth = 0, seen = new WeakSet()) { return project(item, readTable, depth, seen); }

// A failure item is `{session, error, code}`; the session id is protocol, the text is data.
const failureTable = { session: keep, code: keep, hasSecret: keep, error: bounded };
const redactFailure = (failure, depth = 0, seen = new WeakSet()) => project(failure, failureTable, depth, seen);

// A digest/phase/step error entry. `code`/`hasSecret` are the producer's protocol fields;
// `error` is text; `details` is opaque and keeps its keys but redacts its values.
const errorEntryTable = {
  code: keep, hasSecret: keep, step: keep, type: keep, phase: keep, error: bounded,
  failures: arrayOf(redactFailure),
  details: value => redactDeep(value)
};
const redactErrorEntry = (entry, depth = 0, seen = new WeakSet()) => project(entry, errorEntryTable, depth, seen);

const cleanupTable = {
  failures: arrayOf(redactFailure),
  ...keepFields(['policy', 'closed', 'failed', 'timedOut', 'skipped', 'kept'])
};
const redactCleanup = (cleanup, depth = 0, seen = new WeakSet()) => project(cleanup, cleanupTable, depth, seen);

// `steps[].result` has one shape per step type: a session id (open), extract rows, an
// open_batch/read_batch/close_batch summary with sessions/results/failures, or a plain
// action result.
const resultTable = {
  error: bounded, details: value => redactDeep(value),
  sessions: arrayOf(redactReadItem),
  results: arrayOf(redactReadItem),
  rows: arrayOf(redactRow),
  failures: arrayOf(redactFailure),
  cleanup: nested(redactCleanup),
  ...keepFields(['code', 'hasSecret', 'ok', 'partial', 'stopped', 'skipped', 'count', 'opened',
    'closed', 'failed', 'createdTabs', 'concurrency', 'elapsedMs', 'truncated', 'waitedMs',
    'roundId', 'round', 'policy', 'reason', 'errors'])
};
const redactResult = (result, depth = 0, seen = new WeakSet()) => typeof result === 'string'
  ? result : project(result, resultTable, depth, seen);

const stepTable = {
  error: bounded, result: nested(redactResult),
  ...keepFields(['index', 'type', 'name', 'ok', 'durationMs', 'code', 'hasSecret'])
};
const redactStep = (step, depth = 0, seen = new WeakSet()) => project(step, stepTable, depth, seen);

const phaseTable = {
  errors: arrayOf(redactErrorEntry),
  ...keepFields(['name', 'type', 'startedAt', 'durationMs', 'ok', 'count', 'navigations',
    'concurrency', 'peakTabs', 'opened', 'failed', 'skipped', 'partial', 'closed', 'code',
    'hasSecret'])
};
const redactPhase = (phase, depth = 0, seen = new WeakSet()) => project(phase, phaseTable, depth, seen);

// Protocol-aware, idempotent artifact redaction: the full digest plus every step result.
const artifactTable = {
  cards: arrayOf(redactRow),
  reads: arrayOf(redactReadItem),
  errors: arrayOf(redactErrorEntry),
  phases: arrayOf(redactPhase),
  steps: arrayOf(redactStep),
  ...keepFields(['code', 'hasSecret', 'ok', 'partial'])
};
const redactArtifact = (value, depth = 0, seen = new WeakSet()) => project(value, artifactTable, depth, seen);

// The artifact error envelope: the producer's `code`/`hasSecret` survive verbatim and the
// opaque `details` is data-mode (so a `details.code` is redacted while the envelope `code`
// is not). Only the message is text-redacted and bounded.
const artifactError = error => redactError(error, codes.ACTION_FAILED);

// The digest error envelope has its own, narrower schema: S4 keeps `details` out of the digest
// (AC-19: no new keys), while `code`/`hasSecret` are producer protocol fields. Reuse
// `redactError` and drop only `details`, so message redaction and the 500 bound stay shared.
const digestError = (error, fallbackCode = codes.ACTION_FAILED) => {
  const { details, ...rest } = redactError(error, fallbackCode);
  return rest;
};
// Errors are built once with the full artifact envelope, then the digest view drops `details`.
// A digest `phases[]` entry keeps its own `errors[]` list, so both lists are stripped together.
const digestEntry = entry => {
  if (!entry || typeof entry !== 'object') return entry;
  const { details, ...rest } = entry;
  return rest;
};
const digestPhase = phase => ({ ...phase, errors: Array.isArray(phase.errors) ? phase.errors.map(digestEntry) : phase.errors });

// Runtime read copy for the artifact: truncate first, then redact, then re-bound to the
// truncated length. Redacting first would let `redacted` grow a short body (and the whole
// artifact) past the step's `maxChars`; `body` re-cuts to the original length, so the body
// never grows and a token split at the cut can never leave a prefix behind. The final slice
// keeps the ellipsis `snippet` adds for an over-long body from pushing it past `maxChars`.
const artifactText = (text, maxChars) => {
  const cut = snippet(text, maxChars);
  const redacted = body(cut);
  return typeof redacted === 'string' && redacted.length > maxChars
    ? redacted.slice(0, maxChars) : redacted;
};
const redactRead = (read, maxChars) => ({
  ...redactReadItem(read),
  // Same schema rule as the store adapter: a non-string body fails closed instead of being
  // stringified down to `''` by `snippet`.
  text: typeof read.text === 'string' ? artifactText(read.text, maxChars) : failClosed(read.text)
});

// Runs artifacts are plain local JSON with a seven-day retention window. Both directions go
// through the schema-aware redactor: a write keeps protocol fields and redacts opaque data,
// and a read re-runs it so an artifact written by an older build (or by hand) cannot hand a
// token back through `runs show`. The file itself is never rewritten on read.
export function createRunStore({ stateDir = home, now = () => Date.now(), clean = true } = {}) {
  const directory = join(stateDir, runsDirName);
  function prune() {
    if (!clean) return;
    let entries;
    try { entries = readdirSync(directory); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry);
      try {
        if (!entry.endsWith('.json') || statSync(path).mtimeMs > now() - runRetentionMs) continue;
        rmSync(path, { force: true });
      } catch {}
    }
  }
  return {
    directory,
    write(runId, value) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      prune();
      const path = join(directory, `${runId}.json`);
      writeFileSync(path, JSON.stringify(redactArtifact(value), null, 2), { mode: 0o600 });
      return path;
    },
    read(runId) {
      if (!/^[a-f0-9-]{36}$/.test(runId)) return null;
      prune();
      try {
        const path = join(directory, `${runId}.json`);
        if (statSync(path).mtimeMs <= now() - runRetentionMs) return null;
        // Defensive re-redaction: an artifact written before this build (or by hand) is still
        // returned redacted, and the file on disk is left exactly as it was.
        return redactArtifact(JSON.parse(readFileSync(path, 'utf8')));
      } catch { return null; }
    },
    // Metadata for `tab-ferre runs list`: enough to identify a run without loading step
    // bodies into a terminal. Corrupt or expired artifacts are ignored, never fatal.
    list() {
      prune();
      let entries;
      try { entries = readdirSync(directory); } catch { return []; }
      const values = [];
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue;
        const runId = entry.slice(0, -'.json'.length);
        if (!/^[a-f0-9-]{36}$/.test(runId)) continue;
        try {
          const path = join(directory, entry);
          const info = statSync(path);
          if (info.mtimeMs <= now() - runRetentionMs) continue;
          const value = JSON.parse(readFileSync(path, 'utf8'));
          values.push({
            runId, name: typeof value.name === 'string' ? value.name : '',
            ok: value.ok === true, partial: value.partial === true,
            reason: typeof value.reason === 'string' ? value.reason : null,
            finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : null,
            elapsedMs: Number.isFinite(value.elapsedMs) ? value.elapsedMs : null,
            peakTabs: Number.isFinite(value.peakTabs) ? value.peakTabs : null,
            navigations: Number.isFinite(value.navigations) ? value.navigations : null,
            detailNavigations: Number.isFinite(value.detailNavigations) ? value.detailNavigations : null,
            artifactBytes: info.size
          });
        } catch {}
      }
      return values.sort((left, right) =>
        String(right.finishedAt || '').localeCompare(String(left.finishedAt || '')));
    },
    // `tab-ferre runs clear`: delete every artifact this store owns. Only UUID-named JSON
    // files are touched, so an unrelated file in the directory survives.
    clear() {
      let entries;
      try { entries = readdirSync(directory); } catch { return 0; }
      let deleted = 0;
      for (const entry of entries) {
        if (!entry.endsWith('.json') || !/^[a-f0-9-]{36}\.json$/.test(entry)) continue;
        try { rmSync(join(directory, entry), { force: true }); deleted++; } catch {}
      }
      return deleted;
    },
    prune
  };
}

export function createWorkflow({
  workspace, safety, stateDir = home, now = () => Date.now(),
  sleep = delay, signal = null, store = null, ownerForRun = id => `workflow-${id}`,
  cleanupMs = cleanupDeadlineMs
} = {}) {
  const runs = store || createRunStore({ stateDir, now });
  const active = new Map();
  // Completion order, oldest first, of runs whose digest is final. Only a `done` entry ever
  // enters this list, so the cap cannot evict a `running` one; the guard below keeps that true
  // even if a future caller records a run before its state settles.
  const finished = [];
  let pending = 0;
  const retainFinished = runId => {
    if (finished.includes(runId)) return;
    finished.push(runId);
    while (finished.length > retainedRunLimit) {
      // Drop the oldest entry that is actually done; a still-running run stays in `active` and
      // out of the count, so the list can never grow past the cap in a stuck state.
      const index = finished.findIndex(id => active.get(id)?.state === 'done');
      if (index < 0) return;
      active.delete(finished[index]);
      finished.splice(index, 1);
    }
  };
  const abortError = () => Object.assign(new Error('Workflow cancelled'), { code: codes.STOPPED });

  async function run(args) {
    const definition = normalizeWorkflow(args, { safety });
    const runId = randomUUID();
    const startedAt = now();
    const budgetMs = definition.budgetMs;
    const ownerId = ownerForRun(runId);
    const entry = { state: 'running', runId, startedAt, status: 'running' };
    active.set(runId, entry);
    pending++;
    const controller = new AbortController();
    let externalCancel = false;
    // One cleanup budget per run: every close attempted after a halt shares it, so a close
    // serialized behind an in-flight open cannot stack phase after phase past the bound.
    let cleanupStartedAt = null;
    const armCleanup = () => { if (cleanupStartedAt === null) cleanupStartedAt = Date.now(); };
    const cleanupRemainingMs = () => cleanupStartedAt === null
      ? cleanupMs : Math.max(0, cleanupStartedAt + cleanupMs - Date.now());
    const cancelRun = () => {
      externalCancel = true;
      armCleanup();
      controller.abort();
    };
    entry.controller = controller;
    entry.cancel = cancelRun;
    const onAbort = () => cancelRun();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const digest = {
      ok: false, runId, elapsedMs: 0, budgetMs: definition.budgetMs,
      phases: [], errors: [], reasons: [], cards: [], reads: [],
      budget: { maxTabs: 10, maxNavigations, stepTimeoutMs: maxStepTimeoutMs },
      counts: { opened: 0, read: 0, closed: 0, extracted: 0, failed: 0, steps: 0 },
      peakTabs: 0, navigations: 0, detailNavigations: 0, navigationsPerMinute: 0,
      challenge: false, cooldownUntil: null, partial: false,
      artifact: null, reason: null
    };
    const steps = [];
    const stepResults = new Map();
    let fatal = null, halted = null;
    const rememberReason = reason => {
      if (!reason || halted) return;
      halted = reason;
      if (!digest.reasons.includes(reason)) digest.reasons.push(reason);
    };
    const abort = reason => {
      if (!halted) {
        rememberReason(reason);
        armCleanup();
        controller.abort();
        safety.stop(ownerId, { reason, origin: definition.steps[0]?.url });
      }
    };
    const stepTimeoutError = () => {
      const error = fail('Workflow step timeout', 409, codes.STEP_TIMEOUT);
      error.workflowReason = 'STEP_TIMEOUT';
      return error;
    };
    // A hard step deadline cannot rely on the bridge honoring its AbortSignal: a delayed or
    // hung browser call may ignore it. Race the awaited step against the timeout and abandon
    // the call at the deadline; its cleanup keeps running in the workspace, while the run
    // reports STEP_TIMEOUT without waiting out the host command timeout. Abandoned calls are
    // remembered so the round is closed again once they settle.
    const abandoned = new Set();
    const raceDeadline = promise => new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener('abort', onAbort);
        callback(value);
      };
      const onAbort = () => {
        if (halted !== 'STEP_TIMEOUT') return;
        abandoned.add(promise);
        finish(reject, stepTimeoutError());
      };
      if (controller.signal.aborted && halted === 'STEP_TIMEOUT') {
        abandoned.add(promise);
        finish(reject, stepTimeoutError());
        return;
      }
      controller.signal.addEventListener('abort', onAbort, { once: true });
      promise.then(value => finish(resolve, value), error => finish(reject, error));
    });
    // After a step deadline, cleanup gets one short grace turn to finish fast closes; a slow
    // close is left running in the background and the digest records the residual tab.
    const stepCleanupGraceMs = 20;
    // Batch failure lists keep the session id (protocol) and a redacted message. A producer
    // `hasSecret` flag survives; the opaque `details` is dropped because the digest schema
    // (S4) has no `details`. A nested `details` is still data-mode inside an artifact envelope,
    // so passing it here is safe — `digestError` strips it from the digest item.
    const failureDetails = items => items.map(item => ({
      session: item.session || item.id || '',
      ...digestError({
        message: item.error || item.code || 'failed',
        code: item.code,
        ...(item.hasSecret !== undefined ? { hasSecret: item.hasSecret } : {}),
        ...(item.details !== undefined ? { details: item.details } : {})
      }, codes.ACTION_FAILED)
    }));
    // A close failure is retried once; anything still open is reported as a residual tab so
    // the digest is partial and the caller knows cleanup was incomplete.
    const closeWithRetry = async (ids, { bounded = false, signal = null } = {}) => {
      const collect = result => (result.results || [])
        .filter(item => !item.ok && !item.skipped)
        .map(item => ({ session: item.session, error: item.error, code: item.code }));
      // Only tabs that may still be open (agent/opening) count as residual close failures.
      // A human tab is deliberately kept, and an already-closed session is skipped, so neither
      // belongs in failures after a timeout.
      const timedOut = targets => {
        const modes = new Map(workspace.list({ owner: ownerId }).map(item => [item.id, item.mode]));
        const pending = targets.filter(id => ['agent', 'opening'].includes(modes.get(id)));
        return {
          closed: 0, skipped: targets.length - pending.length, failed: pending.length,
          failures: pending.map(session => ({
            session, error: `close timed out after ${cleanupMs}ms`, code: codes.OUTCOME_UNKNOWN
          }))
        };
      };
      const closeOnce = async targets => {
        const options = signal ? { signal } : undefined;
        if (!bounded) return { result: await workspace.closeMany({ owner: ownerId }, { sessions: targets }, options) };
        const remaining = cleanupRemainingMs();
        if (remaining <= 0) return { timedOut: true };
        const done = await withDeadline(workspace.closeMany({ owner: ownerId }, { sessions: targets }, options), remaining);
        if (done.error) throw done.error;
        return done.timedOut ? { timedOut: true } : { result: done.value };
      };
      const first = await closeOnce(ids);
      if (first.timedOut) return timedOut(ids);
      let closed = first.result.closed || 0, skipped = first.result.skipped || 0;
      let residual = collect(first.result);
      if (residual.length) {
        const retry = await closeOnce(residual.map(item => item.session));
        if (retry.timedOut) {
          const waited = timedOut(residual.map(item => item.session));
          return {
            closed, skipped, failed: waited.failed, failures: waited.failures,
            ...(Number.isInteger(first.result?.concurrency) ? { concurrency: first.result.concurrency } : {})
          };
        }
        closed += retry.result.closed || 0;
        skipped += retry.result.skipped || 0;
        residual = collect(retry.result);
      }
      return {
        closed, skipped, failed: residual.length, failures: failureDetails(residual),
        ...(Number.isInteger(first.result?.concurrency) ? { concurrency: first.result.concurrency } : {})
      };
    };
    // The extension serializes close behind an in-flight open. A bounded cleanup keeps a
    // challenge/cancel from stretching into the 20s bridge timeout; the abandoned close keeps
    // running and the normal round sweep is the backstop.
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
    const timing = () => ({ at: now(), now: () => now(), tabs: () => digest.peakTabs });
    // A budget/cancel stop breaks pacing waits immediately; the safety governor's pacing wait
    // itself is bounded by its own deadline and re-checks stop-all every iteration. A pause
    // sleeps its requested time; an explicit step deadline is enforced by the step timer.
    const pause = async milliseconds => {
      try {
        if (milliseconds <= 0) return;
        if (controller.signal.aborted) throw abortError();
        await Promise.race([
          sleep(milliseconds, { signal: controller.signal }),
          new Promise((_resolve, reject) => {
            if (controller.signal.aborted) { reject(abortError()); return; }
            controller.signal.addEventListener('abort', () => reject(abortError()), { once: true });
          })
        ]);
      } catch { throw abortError(); }
    };
    let stepStartedAt = 0;
    const check = (stepTimeout) => {
      if (halted) {
        const error = fail(`Workflow stopped: ${halted}`, 409, codes.STOPPED);
        error.workflowReason = halted;
        throw error;
      }
      if (controller.signal.aborted) {
        const reason = externalCancel ? 'CANCELLED' : 'STOPPED';
        rememberReason(reason);
        const error = fail(`Workflow stopped: ${reason}`, 409, codes.STOPPED);
        error.workflowReason = reason;
        throw error;
      }
      if (now() - startedAt >= budgetMs) {
        const error = fail('Workflow budget exceeded', 409, codes.QUOTA_EXCEEDED);
        error.code = 'BUDGET_EXCEEDED';
        error.workflowReason = 'BUDGET_EXCEEDED';
        abort('BUDGET_EXCEEDED');
        throw error;
      }
      if (stepTimeout && stepStartedAt && now() - stepStartedAt > stepTimeout) {
        const error = fail('Workflow step timeout', 409, codes.STEP_TIMEOUT);
        error.workflowReason = 'STEP_TIMEOUT';
        abort('STEP_TIMEOUT');
        throw error;
      }
    };
    const guard = async () => {
      check();
      // open_many charges one navigation per real open through its own guardNavigation; this
      // seam is a gate only (count 0), so a workflow open is charged exactly once.
      await safety.guardNavigation(ownerId, {
        origin: definition.origin || definition.steps[0]?.url || 'https://fixture.test',
        profile: definition.profile, allowFast: definition.allowFast,
        count: 0, cooldownAll: true, signal: controller.signal
      });
      check();
    };
    // A challenge raised by read/scroll/extract/navigate must start the run's cleanup clock
    // and abort the workflow before stopAfterChallenge sweeps siblings.
    const actionOptions = () => ({
      signal: controller.signal,
      cleanupRemaining: () => cleanupRemainingMs(),
      onChallenge: () => abort('CHALLENGE')
    });
    const job = (async () => {
    try {
      // A fresh owner never inherits an earlier stop, so select the workflow's profile once
      // and let guardBatch guardNavigation use it (cooldown, stop-all and the tab budget).
      safety.selectProfile(ownerId, { profile: definition.profile, allowFast: definition.allowFast });
      safety.guardBatch({
        owner: ownerId, origin: definition.steps[0]?.url,
        profile: definition.profile, allowFast: definition.allowFast,
        tabs: 0
      });
      const vars = new Map();
      const resolve = value => isVariable(value) ? vars.get(value.slice(1)) : value;
      const remember = (result, as) => { if (as) vars.set(as, result); return result; };
      for (const [index, step] of definition.steps.entries()) {
        check();
        stepStartedAt = now();
        const stepStart = timing();
        const navBefore = digest.navigations;
        // An explicit timeoutMs is a hard per-step deadline; omitted means the run budget is
        // the only time bound (batch steps can legitimately spend their time in pacing waits).
        const timeoutMs = step.timeoutMs;
        const label = step.as || `${step.type}-${index + 1}`;
        // The deadline aborts an in-flight browser call and makes the run partial with
        // STEP_TIMEOUT.
        const stepTimer = timeoutMs === undefined ? null : setTimeout(() => {
          if (!halted) abort('STEP_TIMEOUT');
        }, timeoutMs);
        let result;
        try {
          if (step.type === 'open') {
            if (digest.navigations >= maxNavigations) {
              const error = fail('Workflow navigation budget exceeded', 409, codes.QUOTA_EXCEEDED);
              error.code = 'BUDGET_EXCEEDED';
              error.workflowReason = 'BUDGET_EXCEEDED';
              abort('BUDGET_EXCEEDED');
              throw error;
            }
            const url = webUrl(resolve(step.url));
            // open_many already enforces the profile's total-tab budget; single `open` steps
            // go through the same pre-flight so consecutive opens cannot exceed safe's four.
            const activeTabs = workspace.list({ owner: ownerId })
              .filter(item => item.mode !== 'closed').length;
            safety.guardBatch({
              owner: ownerId, origin: url.origin, profile: definition.profile,
              allowFast: definition.allowFast, tabs: activeTabs + 1
            });
            const opened = await raceDeadline(workspace.open(ownerId, {
              url: url.href, name: step.name ? step.name.trim() : definition.name, new_round: true
            }, startedAt, {
              signal: controller.signal,
              cleanupRemaining: () => cleanupRemainingMs(),
              onChallenge: () => abort('CHALLENGE')
            }));
            if (!opened?.id) throw fail('Open did not return a session id', 409, codes.UNKNOWN_SESSION);
            digest.navigations++;
            digest.counts.opened++;
            // The workflow owns the session id in its variables; the digest keeps only the
            // redacted URL, never a page body or a raw token. `$name` resolves to this id.
            result = opened.id;
            digest.peakTabs = Math.max(digest.peakTabs, digest.counts.opened - digest.counts.closed);
          } else if (step.type === 'scroll') {
            const session = resolve(step.session);
            result = await raceDeadline(workspace.perform({ owner: ownerId }, session, 'scroll', {
              dy: step.dy ?? 0, dx: step.dx ?? 0
            }, actionOptions()));
            if (step.waitMs) await pause(step.waitMs);
          } else if (step.type === 'extract') {
            const session = resolve(step.session);
            const rows = [], raws = [];
            const limit = step.limit ?? maxRows;
            for (let attempt = 0; attempt < 4; attempt++) {
              check(timeoutMs);
              const extracted = await raceDeadline(workspace.perform({ owner: ownerId }, session, 'extract', {
                root: step.root, fields: step.fields, limit,
                ...(step.frames ? { frames: step.frames } : {}),
                ...(step.required ? { required: step.required } : {})
              }, { ...actionOptions(), internalRaw: true }));
              rows.push(...(extracted.rows || []));
              const raw = rawHrefsOf(extracted);
              if (raw) raws.push(...raw);
              if (rows.length >= limit || !(extracted.rows || []).length) break;
              check(timeoutMs);
              await raceDeadline(workspace.perform({ owner: ownerId }, session, 'scroll', { dy: 1200 }, actionOptions()));
              await pause(400);
            }
            // Keep each row's host-only raw hrefs aligned through truncation and dedupe, then
            // publish only redacted rows. open_batch reads the raw values from the WeakMap.
            let pairs = rows.slice(0, limit).map((row, index) => ({ row, raw: raws[index] || {} }));
            const previous = step.append ? vars.get(step.as || '') : null;
            if (previous?.rows) {
              const previousRaw = rawStore.get(previous) || [];
              pairs = dedupe([
                ...previous.rows.map((row, index) => ({ row, raw: previousRaw[index] || {} })),
                ...pairs
              ], step.dedupeBy, pair => pair.row).slice(0, maxRows);
            }
            result = {
              ok: true, count: pairs.length, rows: pairs.map(pair => redactRow(pair.row)),
              truncated: pairs.length >= maxRows
            };
            rawStore.set(result, pairs.map(pair => pair.raw));
            digest.cards = [...digest.cards, ...result.rows].slice(0, maxRows);
            digest.counts.extracted += pairs.length;
          } else if (step.type === 'open_batch') {
            const from = resolve(step.from);
            const field = step.field || 'href';
            const fromRaws = rawStore.get(from);
            const values = step.from !== undefined
              ? (from?.rows || []).map((row, index) =>
                  (fromRaws?.[index]?.[field] ?? row?.[field]))
              : step.urls.map(resolve);
            const urls = values.filter(value => typeof value === 'string' && value);
            if (!urls.length) throw fail('open_batch has no URLs', 400, codes.INVALID_REQUEST);
            if (definition.origin) {
              const targetOrigin = webUrl(urls[0]).origin;
              if (urls.some(value => webUrl(value).origin !== targetOrigin))
                throw fail('open_batch requires every URL to share one origin', 400, codes.ORIGIN_MISMATCH);
              if (targetOrigin !== definition.origin)
                throw fail('open_batch URL leaves the workflow origin', 409, codes.ORIGIN_MISMATCH);
            }
            // batchSize defaults to one full batch (maxBatch); concurrency only controls the
            // wave size inside that batch, never the grouping. The round may already hold a
            // feed, a kept-live tab or earlier batch results, so every chunk is also lowered to
            // the slots actually free. Without that, openMany's all-or-nothing pre-checks (round
            // quota and the profile's total-tab budget) would fail the whole step with
            // QUOTA_EXCEEDED instead of opening what fits.
            const requestedBatchSize = step.batchSize ?? maxBatch;
            // The profile budget binds a batch just as hard as the round and host caps:
            // open_many rejects a batch larger than the profile total before its own allowance
            // logic can run. guardBatch with tabs:0 keeps the stop-all/cooldown checks and
            // returns the same maxTabs open_many will apply.
            const profileTabs = () => {
              if (typeof safety.guardBatch !== 'function') return maxBatch;
              return safety.guardBatch({
                owner: ownerId, origin: definition.origin || definition.steps[0]?.url,
                profile: definition.profile, allowFast: definition.allowFast, tabs: 0
              }).maxTabs;
            };
            const roundRoom = () => {
              if (typeof workspace.quota !== 'function') return maxBatch;
              const quota = workspace.quota(ownerId);
              // openMany supersedes an older round before opening; that round's tabs free up.
              const supersedes = !step.noRound && quota.roundCreated !== null && quota.roundCreated < startedAt;
              const roundRoom = supersedes ? quota.roundCap : quota.roundRoom;
              const ownerActive = supersedes
                ? Math.max(0, quota.ownerActive - quota.inRound) : quota.ownerActive;
              const profileRoom = Math.max(0, profileTabs() - ownerActive);
              const globalRoom = supersedes
                ? Math.max(0, quota.globalTabs - (quota.activeTabs - quota.inRound))
                : quota.globalRoom;
              return Math.max(0, Math.min(roundRoom, profileRoom, globalRoom));
            };
            const sessions = [];
            const batchFailures = [];
            const skippedQuota = [];
            let batchCode = null, batchConcurrency = 1;
            for (let offset = 0; offset < urls.length;) {
              check(timeoutMs);
              const room = roundRoom();
              if (room <= 0) {
                skippedQuota.push(...urls.slice(offset));
                break;
              }
              const size = Math.min(requestedBatchSize, room);
              const batch = urls.slice(offset, offset + size);
              offset += size;
              const opened = await raceDeadline(workspace.openMany(ownerId, {
                urls: batch.map(url => webUrl(url).href),
                name: definition.name,
                ...(step.noRound ? {} : { newRound: true }),
                ...(step.referrer ? { referrer: step.referrer } : {}),
                ...(step.keepLive ? { keepLive: true } : {}),
                concurrency: step.concurrency ?? size,
                ...(step.ramp ? { ramp: step.ramp } : {}),
                batchPauseMs: step.batchPauseMs ?? 0,
                cleanup: 'close_opened'
              }, startedAt, {
                guard, signal: controller.signal,
                cleanupRemaining: () => cleanupRemainingMs(),
                onChallenge: () => abort('CHALLENGE')
              }));
              // With ramp, the phase reports its largest actual wave, not the configured lane
              // pool; without ramp the wave is the whole chunk. This is what openMany runs.
              batchConcurrency = Math.max(batchConcurrency,
                ...rampWaves(step.ramp, step.concurrency ?? size, batch.length));
              const liveBefore = digest.counts.opened - digest.counts.closed;
              digest.navigations += opened.opened || 0;
              digest.detailNavigations += opened.opened || 0;
              digest.counts.opened += opened.opened || 0;
              digest.counts.failed += opened.failed || 0;
              // Tabs closed by the challenge sibling sweep are as closed as the ones this
              // call's close_opened cleanup reports; both belong to the run's closed count.
              digest.counts.closed += opened.closedByChallenge || 0;
              // Peak counts every session the call created, including a tab whose open failed
              // after the record existed and is closed by close_opened below. Successful opens
              // alone undercount that transient.
              digest.peakTabs = Math.max(digest.peakTabs, liveBefore + (opened.createdTabs ?? opened.opened ?? 0));
              // open_many's close_opened cleanup runs inside the step; its closed/failed tabs
              // belong to this workflow's counts and errors, not only to the nested call.
              if (opened.cleanup) {
                digest.counts.closed += opened.cleanup.closed || 0;
                digest.counts.failed += opened.cleanup.failed || 0;
                if (opened.cleanup.failed) {
                  const cleanupFailures = failureDetails(opened.cleanup.failures || []);
                  digest.errors.push({
                    step: index + 1, type: step.type, phase: 'cleanup',
                    error: `${opened.cleanup.failed} tab(s) could not be closed`,
                    code: opened.cleanup.timedOut ? codes.OUTCOME_UNKNOWN : codes.ACTION_FAILED,
                    failures: cleanupFailures
                  });
                  batchFailures.push(...cleanupFailures.map(item => ({ ...item, error: `close failed: ${item.error}` })));
                }
              }
              digest.peakTabs = Math.max(digest.peakTabs, digest.counts.opened - digest.counts.closed);
              const okSessions = (opened.sessions || []).filter(item => item.ok && item.id);
              // A halted batch was already swept by close_opened; reading those sessions would
              // only produce NO_SUCH_TAB noise. The open failure is the reported outcome.
              const groupClosed = Boolean(opened.cleanup && (opened.cleanup.closed || opened.cleanup.failed));
              if (step.read && okSessions.length && !groupClosed) {
                check(timeoutMs);
                const read = await raceDeadline(workspace.readMany({ owner: ownerId }, {
                  sessions: okSessions.map(item => item.id),
                  ...(step.concurrency ? { concurrency: step.concurrency } : {}),
                  ...(step.read || {})
                }, {
                  guard, signal: controller.signal,
                  cleanupRemaining: () => cleanupRemainingMs(),
                  onChallenge: () => abort('CHALLENGE')
                }));
                digest.counts.read += read.results.filter(item => item.ok).length;
                digest.counts.failed += read.errors || 0;
                // A read challenge sweeps the round's other tabs inside readMany; those are
                // closed for this run even though closeWithRetry will only see them as skipped.
                digest.counts.closed += read.closedByChallenge || 0;
                const readStopped = read.stopped || read.code || read.challenge || externalCancel;
                const readFailures = read.results.filter(item => !item.ok && !item.skipped);
                if (readFailures.length) {
                  digest.errors.push({
                    step: index + 1, type: step.type, phase: 'read',
                    // `readMany`'s top-level error is a producer error too: a guard message can
                    // carry the page URL, so it goes through the same digest adapter.
                    ...artifactError({
                      message: read.error || `${readFailures.length} read(s) failed`,
                      code: read.code || readFailures[0].code
                    }),
                    failures: failureDetails(readFailures)
                  });
                  batchFailures.push(...failureDetails(readFailures));
                }
                if (read.stopped || read.code) {
                  const stopCode = read.code || (read.challenge ? 'CHALLENGE' : 'STOPPED');
                  rememberReason(externalCancel ? 'CANCELLED' : stopCode);
                  digest.errors.push({
                    step: index + 1, type: step.type, phase: 'read',
                    ...artifactError({ message: read.error || stopCode, code: read.code || stopCode })
                  });
                  if (stopCode === codes.COOLDOWN)
                    digest.cooldownUntil = safety.status(ownerId).cooldownUntil || digest.cooldownUntil;
                  if (stopCode !== 'CHALLENGE') abort(stopCode);
                }
                for (const item of read.results) {
                  // Artifact keeps the full bounded read; the digest gets only a snippet.
                  sessions.push({
                    ...okSessions[item.index], ok: item.ok,
                    url: redactUrl(item.url || okSessions[item.index]?.url || ''),
                    read: redactRead(item, step.read?.maxChars ?? 2000)
                  });
                  // The snippet is redacted before it is cut, so a truncation never leaves a
                  // token prefix; `code` is the producer's protocol code and is kept.
                  digest.reads.push({
                    index: item.index,
                    title: redactText(item.title || ''),
                    url: redactUrl(item.url || ''),
                    snippet: snippet(redactText(item.text), definition.maxChars),
                    ok: item.ok,
                    ...(item.code ? { code: item.code } : {})
                  });
                }
                digest.reads = digest.reads.slice(0, maxDetails);
                const closed = await raceDeadline(closeWithRetry(okSessions.map(item => item.id), {
                  bounded: readStopped, signal: controller.signal
                }));
                digest.counts.closed += closed.closed || 0;
                digest.counts.failed += closed.failed || 0;
                if (closed.failed) {
                  digest.errors.push({
                    step: index + 1, type: step.type, phase: 'close',
                    error: `${closed.failed} tab(s) could not be closed`,
                    code: codes.ACTION_FAILED, failures: closed.failures
                  });
                  batchFailures.push(...closed.failures.map(item => ({ ...item, error: `close failed: ${item.error}` })));
                }
                if (read?.challenge || (read?.results || []).some(item => item.code === codes.CHALLENGE)) {
                  digest.challenge = true;
                  abort('CHALLENGE');
                  digest.cooldownUntil = safety.status(ownerId).cooldownUntil;
                } else if (externalCancel) {
                  // An external cancel during the last read still makes the run partial.
                  rememberReason('CANCELLED');
                  digest.errors.push({ step: index + 1, type: step.type, ...artifactError(abortError()) });
                }
              } else sessions.push(...okSessions.map(item => ({ ...item, url: redactUrl(item.url) })));
              digest.peakTabs = Math.max(digest.peakTabs, digest.counts.opened - digest.counts.closed);
              const openFailures = (opened.sessions || []).filter(item => !item.ok && !item.skipped);
              if (opened.code === 'CHALLENGE' || openFailures.some(item => item.code === codes.CHALLENGE)) {
                digest.challenge = true;
                abort('CHALLENGE');
                digest.cooldownUntil = safety.status(ownerId).cooldownUntil;
              } else if (!opened.ok || opened.partial || openFailures.length) {
                const code = opened.code || 'PARTIAL';
                digest.errors.push({
                  step: index + 1, type: step.type,
                  error: redactText(opened.error || code || 'partial').slice(0, 500),
                  code: code || codes.ACTION_FAILED,
                  failures: failureDetails(openFailures)
                });
                batchFailures.push(...failureDetails(openFailures));
                // A single open failure is reported but does not stop later batches. Stops,
                // quota, cooldown and cancellation do.
                const stopCodes = new Set([codes.QUOTA_EXCEEDED, codes.COOLDOWN, codes.STOPPED, 'BUDGET_EXCEEDED', 'CANCELLED']);
                if (externalCancel || stopCodes.has(code)) {
                  batchCode = code;
                  rememberReason(externalCancel ? 'CANCELLED' : code);
                  if (code === codes.COOLDOWN)
                    digest.cooldownUntil = safety.status(ownerId).cooldownUntil || digest.cooldownUntil;
                }
              }
            }
            // URLs that found no free slot were never attempted; report them as a quota
            // partial (the same contract open_many uses) instead of a fatal step.
            if (skippedQuota.length) {
              const message = `${skippedQuota.length} URL(s) skipped: the round tab quota is full`;
              batchCode = batchCode || codes.QUOTA_EXCEEDED;
              rememberReason(codes.QUOTA_EXCEEDED);
              digest.errors.push({
                step: index + 1, type: step.type, error: message, code: codes.QUOTA_EXCEEDED
              });
              batchFailures.push({ session: '', error: message, code: codes.QUOTA_EXCEEDED });
            }
            result = {
              ok: !halted && batchFailures.length === 0, sessions, count: sessions.length,
              concurrency: batchConcurrency,
              partial: Boolean(halted) || batchFailures.length > 0,
              ...(batchCode || halted ? { code: batchCode || halted } : {}),
              ...(batchFailures.length ? { failures: batchFailures } : {})
            };
          } else if (step.type === 'read_batch') {
            const from = resolve(step.from);
            const ids = step.sessions ? step.sessions.map(resolve) : (from?.sessions || []).map(item => item.id);
            const read = await raceDeadline(workspace.readMany({ owner: ownerId }, {
              sessions: ids,
              ...(step.concurrency ? { concurrency: step.concurrency } : {}),
              ...(step.read || {})
            }, {
              guard, signal: controller.signal,
              cleanupRemaining: () => cleanupRemainingMs(),
              onChallenge: () => abort('CHALLENGE')
            }));
            digest.counts.read += read.results.filter(item => item.ok).length;
            digest.counts.failed += read.errors || 0;
            // Tabs closed by the challenge sibling sweep belong to this run's closed count.
            digest.counts.closed += read.closedByChallenge || 0;
            if (read.challenge) {
              digest.challenge = true;
              abort('CHALLENGE');
              digest.cooldownUntil = safety.status(ownerId).cooldownUntil;
            }
            const readFailures = read.results.filter(item => !item.ok && !item.skipped);
            const readStopped = read.stopped || read.code || read.challenge || externalCancel;
            const stopCode = externalCancel ? 'CANCELLED' : (read.code || (read.challenge ? 'CHALLENGE' : 'STOPPED'));
            if (readStopped) {
              rememberReason(stopCode);
              if (stopCode === codes.COOLDOWN)
                digest.cooldownUntil = safety.status(ownerId).cooldownUntil || digest.cooldownUntil;
              if (stopCode !== 'CHALLENGE') abort(stopCode);
            }
            if (readStopped || readFailures.length) {
              digest.errors.push({
                step: index + 1, type: 'read_batch',
                ...artifactError({ message: read.error || read.code || `${readFailures.length} read(s) failed`, code: read.code }),
                ...(readFailures.length ? { failures: failureDetails(readFailures) } : {})
              });
              // A stop/cancel closes the whole read set. A single item failure must not close
              // a successful feed or sibling tab; the final round cleanup handles them.
              if (readStopped) {
                const closed = await raceDeadline(closeWithRetry(ids, { bounded: true }));
                digest.counts.closed += closed.closed || 0;
                digest.counts.failed += closed.failed || 0;
                if (closed.failed) {
                  digest.errors.push({
                    step: index + 1, type: 'read_batch', phase: 'close',
                    error: `${closed.failed} tab(s) could not be closed`,
                    code: codes.ACTION_FAILED, failures: closed.failures
                  });
                }
              }
              result = {
                ...read, ok: false, partial: true,
                ...(readFailures.length ? { failures: failureDetails(readFailures) } : {})
              };
            } else result = read;
          } else if (step.type === 'close_batch') {
            const from = resolve(step.from);
            const ids = step.sessions ? step.sessions.map(resolve) : (from?.sessions || []).map(item => item.id);
            const closed = await raceDeadline(closeWithRetry(ids, { signal: controller.signal }));
            digest.counts.closed += closed.closed || 0;
            digest.counts.failed += closed.failed || 0;
            if (closed.failed) {
              digest.errors.push({
                step: index + 1, type: 'close_batch',
                error: `${closed.failed} tab(s) could not be closed`,
                code: codes.ACTION_FAILED, failures: closed.failures
              });
              result = { ok: false, ...closed, partial: true };
            } else result = { ok: true, ...closed };
          } else if (step.type === 'pause') {
            await pause(step.ms);
            result = { ok: true, waitedMs: step.ms };
          } else if (step.type === 'assert') {
            const value = resolve(step.from);
            const count = Array.isArray(value) ? value.length : Number(value?.count ?? value?.rows ?? 0);
            if (count < step.atLeast)
              throw fail(`Assertion failed: expected at least ${step.atLeast}, got ${count}`, 409, codes.INVALID_REQUEST);
            result = { ok: true, count };
          }
          // A browser call that ignored the abort still fails the step when it returns late.
          if (timeoutMs !== undefined) check(timeoutMs);
          remember(result, step.as);
          stepResults.set(index + 1, result);
          const phaseErrors = result && Array.isArray(result.failures) && result.failures.length
            ? result.failures
            : result && result.ok === false
              ? [artifactError({ message: result.error || result.code || 'partial', code: result.code })] : [];
          digest.phases.push(phaseOf(label, step.type, stepStart, result, {
            navigations: digest.navigations - navBefore, errors: phaseErrors
          }));
          steps.push({ index: index + 1, type: step.type, name: label, ok: true, durationMs: now() - stepStart.at });
          digest.counts.steps++;
          if (externalCancel && !halted) {
            rememberReason('CANCELLED');
            fatal = abortError();
            break;
          }
        } catch (error) {
          // A challenge must always surface in the digest, even when this step stopped with
          // STOPPED before reaching the branch that records it: a read skipped after a
          // same-batch challenge is the common case, where the open already aborted the run.
          const challengeStop = error.code === codes.CHALLENGE ||
            error.workflowReason === 'CHALLENGE' || halted === 'CHALLENGE';
          const timeoutStop = error.code === codes.STEP_TIMEOUT ||
            error.workflowReason === 'STEP_TIMEOUT' || halted === 'STEP_TIMEOUT';
          // A deadline abort can make an inner batch report its own STOPPED/aborted error
          // before the step returns. The step outcome is STEP_TIMEOUT, so keep one canonical
          // error instead of surfacing the intermediate abort.
          if (timeoutStop && !challengeStop)
            digest.errors = digest.errors.filter(item => item.step !== index + 1);
          if (challengeStop) {
            digest.challenge = true;
            abort('CHALLENGE');
            digest.cooldownUntil = error.cooldownUntil || error.details?.cooldownUntil ||
              safety.status(ownerId).cooldownUntil || digest.cooldownUntil;
          }
          // A cooldown can start mid-run (another owner's challenge); keep its timestamp even
          // when the guard rejects a step before any tab opens.
          if (error.code === codes.COOLDOWN)
            digest.cooldownUntil = error.details?.cooldownUntil ||
              safety.status(ownerId).cooldownUntil || digest.cooldownUntil;
          // The workspace challenge handler closes the round's sibling tabs before returning;
          // those closes belong to this run's counts, or opened-closed drifts by their number.
          digest.counts.closed += Number.isInteger(error.closedTabs) ? error.closedTabs : 0;
          // A step stopped because the run was already challenged reports CHALLENGE, not the
          // generic STOPPED code, so error consumers stay consistent with digest.reason.
          const reported = challengeStop && error.code !== codes.CHALLENGE
            ? { message: error.message, code: codes.CHALLENGE }
            : timeoutStop && error.code !== codes.STEP_TIMEOUT
              ? { message: 'Workflow step timeout', code: codes.STEP_TIMEOUT }
              : error;
          if (error.workflowReason) {
            rememberReason(error.workflowReason);
            if (error.code === 'BUDGET_EXCEEDED') {
              digest.errors.push({ step: index + 1, type: step.type, ...artifactError(error) });
            }
          } else if (externalCancel) rememberReason('CANCELLED');
          else if (error.code === codes.STOPPED) rememberReason('STOPPED');
          else if (error.code === codes.CHALLENGE) rememberReason('CHALLENGE');
          else rememberReason(error.code || 'FAILED');
          digest.errors.push({ step: index + 1, type: step.type, ...artifactError(reported) });
          digest.phases.push(phaseOf(label, step.type, stepStart, { ok: false, ...artifactError(reported) }, {
            navigations: digest.navigations - navBefore, errors: [artifactError(reported)]
          }));
          // The digest keeps its S4 shape; the artifact step entry is the full envelope, so it
          // keeps the producer's opaque `details` (data-mode) that the digest drops.
          steps.push({ index: index + 1, type: step.type, name: label, ok: false, durationMs: now() - stepStart.at, ...artifactError(reported) });
          fatal = error;
          break;
        } finally {
          if (stepTimer) clearTimeout(stepTimer);
        }
      }
    } catch (error) {
      fatal = error;
      rememberReason(error.workflowReason || error.code || 'FAILED');
      if (error.code === codes.COOLDOWN || error.code === codes.STOPPED) {
        digest.cooldownUntil = error.details?.cooldownUntil || digest.cooldownUntil;
      } else digest.errors.push({ step: 0, ...artifactError(error) });
    } finally {
      // Always clean up this workflow's own round. Challenge tabs were handed off by the
      // workspace and are left for the human; all other agent tabs are closed here.
      let cleanup = { closed: 0, failed: 0 };
      const ending = workspace.endRound(ownerId);
      ending.catch(() => {});
      // A successful run has no challenge budget: normal closes may legitimately be slow, so
      // wait for endRound (each bridge command has its own host timeout). Only a
      // challenge/cancel/halt arms the shared 1800ms cleanup budget. A step deadline gets one
      // short grace turn only: the in-flight browser call is already abandoned, and waiting
      // out a slow close would defeat the hard deadline. Its cleanup keeps running in the
      // background and the round sweep is the backstop.
      const armed = cleanupStartedAt !== null;
      const stepTimedOut = halted === 'STEP_TIMEOUT';
      const remaining = armed ? cleanupRemainingMs() : null;
      let stepCleanupPending = false;
      let ended;
      if (!armed) ended = await ending.then(value => ({ value }), error => ({ error }));
      else if (remaining <= 0) ended = { timedOut: true };
      else if (stepTimedOut) {
        stepCleanupPending = true;
        ended = await withDeadline(ending, Math.min(remaining, stepCleanupGraceMs));
      } else ended = await withDeadline(ending, remaining);
      if (ended.timedOut) {
        digest.errors.push({
          step: 0, phase: 'cleanup',
          error: stepCleanupPending
            ? 'cleanup still running after step timeout'
            : `cleanup timed out after ${cleanupMs}ms`,
          code: codes.OUTCOME_UNKNOWN
        });
      } else if (ended.error) {
        digest.errors.push({ step: 0, phase: 'cleanup', ...artifactError(ended.error) });
      } else cleanup = ended.value;
      // An abandoned browser call may still hold its tab busy after the round-end above. Wait
      // for it in the background, then close the remaining round again; otherwise a timed-out
      // read could leave its tab to the idle reaper instead of this run's cleanup.
      if (stepTimedOut && abandoned.size) {
        const pending = [...abandoned];
        Promise.allSettled(pending)
          .then(() => ending.catch(() => {}))
          .then(() => workspace.endRound(ownerId))
          .catch(() => {});
      }
      // An external cancel can arrive while the final close is running; it still decides the
      // outcome, even when every step and every close succeeded.
      if (externalCancel) rememberReason('CANCELLED');
      if (cleanup.failed) {
        digest.errors.push({
          step: 0, phase: 'cleanup',
          error: `${cleanup.failed} tab(s) remain open after cleanup`,
          code: codes.ACTION_FAILED,
          ...(cleanup.failures ? { failures: cleanup.failures.map(item => redactFailure(item)) } : {})
        });
      }
      safety.resume(ownerId);
      signal?.removeEventListener?.('abort', onAbort);
      digest.counts.closed += cleanup.closed || 0;
      digest.counts.failed += cleanup.failed || 0;
      digest.elapsedMs = Math.max(0, now() - startedAt);
      digest.partial = Boolean(halted || fatal || digest.errors.length);
      digest.ok = !digest.partial;
      digest.reason = halted || null;
      if (digest.reason && !digest.reasons.includes(digest.reason)) digest.reasons.unshift(digest.reason);
      digest.navigationsPerMinute = digest.elapsedMs ? Math.round(digest.navigations * 60_000 / digest.elapsedMs) : 0;
      // Errors are accumulated with the full artifact envelope (so the artifact keeps a
      // producer `details`), then the digest view drops `details` from its own errors and from
      // each phase's error list. The artifact is assembled from the unstripped lists.
      const allErrors = digest.errors;
      const allPhases = digest.phases;
      digest.errors = allErrors.map(digestEntry).slice(0, 3);
      digest.phases = allPhases.map(digestPhase);
      const artifact = {
        ...digest, errors: allErrors, phases: allPhases, name: definition.name, profile: definition.profile,
        steps: steps.map(step => ({ ...step, result: stepResults.get(step.index) })),
        finishedAt: new Date(startedAt + digest.elapsedMs).toISOString()
      };
      try { digest.artifact = runs.write(runId, artifact); }
      // The write error is a digest error too: it must not reintroduce the `details` key that
      // the digest schema just dropped.
      catch (error) { digest.errors.push({ step: 0, phase: 'artifact', ...digestError(error) }); }
      entry.state = 'done';
      entry.status = digest.ok ? 'done' : 'partial';
      entry.digest = digest;
      pending--;
      retainFinished(runId);
    }
    return digest;
    })();
    if (definition.async) {
      job.catch(error => {
        if (entry.state === 'running') {
          entry.state = 'done';
          entry.status = 'failed';
          entry.digest = { ok: false, runId, state: 'failed', ...digestError(error) };
          pending--;
          retainFinished(runId);
        }
      });
      return { ok: true, runId, state: 'running', status: 'running', budgetMs: definition.budgetMs };
    }
    return job;
  }

  function status(runId, { cancel = false } = {}) {
    const entry = runId ? active.get(runId) || runs.read(runId) : null;
    if (!entry) return { ok: false, error: `Unknown workflow run: ${runId || 'missing'}`, code: codes.NOT_FOUND };
    if (entry.state === 'running') {
      if (cancel) {
        entry.cancel?.();
        return { ok: true, state: 'cancelling', runId };
      }
      return { ok: true, state: 'running', runId, startedAt: entry.startedAt };
    }
    if (entry.state === 'done') return { ok: true, state: 'done', ...entry.digest };
    // A run read back from an artifact has the digest fields at its top level plus the full
    // step payload; the status reply keeps only the digest surface, never full bodies. The
    // artifact legally keeps `details` (S5), so the disk branch applies the same digest view
    // the live run does before returning it (S4: the digest schema has no `details`).
    // The live digest is capped at three errors, but the artifact stores every error it
    // recorded (with the digest view applied). Re-slicing here dropped the fourth error on
    // read-back, so a status call after a restart told a different story than the live run.
    const { steps: _steps, ...stored } = entry;
    const errors = Array.isArray(stored.errors) ? stored.errors.map(digestEntry) : stored.errors;
    const phases = Array.isArray(stored.phases) ? stored.phases.map(digestPhase) : stored.phases;
    return { ok: true, state: 'done', ...stored, errors, phases };
  }

  return { run, status, get running() { return pending; }, store: runs };
}

