import assert from 'node:assert/strict';
import test from 'node:test';
import {
  forEachMaxItems, forEachMaxSteps, maxSteps, normalizeSteps, runSteps
} from '../src/batch.js';
import { toolList } from '../src/mcp.js';
import { codes } from '../src/errors.js';

test('batch steps are validated against the action catalog', () => {
  assert.throws(() => normalizeSteps([]), /1-20/);
  assert.throws(() => normalizeSteps(Array.from({ length: maxSteps + 1 }, () => ({ action: 'read' }))), /1-20/);
  assert.throws(() => normalizeSteps([{ action: 'nope' }]), /Unsupported step/);
  assert.throws(() => normalizeSteps([{ action: 'read', extra: true }]), /Invalid step 1/);
  assert.throws(() => normalizeSteps([{ action: 'screenshot' }]), /Unsupported step/);
  assert.throws(() => normalizeSteps([{ action: 'click', args: {} }]), /Invalid ref/);
  assert.deepEqual(normalizeSteps([{ action: 'read' }]), [{ action: 'read', args: {} }]);
});

test('secret_fill cannot be hidden inside run or for_each steps', () => {
  assert.throws(
    () => normalizeSteps([{ action: 'secret_fill', args: { ref: 'e1', grantId: 'g_1' } }]),
    error => error.code === codes.INVALID_ARGS
  );
  assert.throws(
    () => normalizeSteps([{ action: 'for_each', args: {
      role: 'button', name: '*',
      steps: [{ action: 'secret_fill', args: { grantId: 'g_1' } }]
    } }]),
    error => error.code === codes.INVALID_ARGS
  );
});

test('batch execution stops at the first failure and keeps partial results', async () => {
  const calls = [];
  const call = async (action, session, args) => {
    calls.push([action, session, args]);
    if (action === 'click') throw Object.assign(new Error('Stale ref'), { code: 'STALE_REF' });
    return { action };
  };
  const result = await runSteps(call, 'session-1', [
    { action: 'read' },
    { action: 'click', args: { ref: 'r' } },
    { action: 'press', args: { key: 'Tab' } }
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.completed, 1);
  assert.deepEqual(result.failed, { index: 2, action: 'click', error: 'Stale ref', code: 'STALE_REF' });
  assert.equal(calls.length, 2);
});

test('batch execution stops on confirmation_required and exposes the token', async () => {
  const calls = [];
  const confirmation = {
    status: 'confirmation_required', code: codes.NEEDS_CONFIRMATION,
    action: 'click', ref: 'pay', target: '立即支付', confirmationToken: 'tok_1', expiresInMs: 90000
  };
  const call = async (action, session, args) => {
    calls.push([action, args]);
    return action === 'click' && args.ref === 'pay' ? confirmation : { ok: true };
  };
  const result = await runSteps(call, 'session-1', [
    { action: 'read' },
    { action: 'click', args: { ref: 'pay' } },
    { action: 'press', args: { key: 'Tab' } }
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.completed, 1);
  assert.equal(result.results.length, 1, 'the gated step is not recorded as successful');
  assert.equal(result.failed.index, 2);
  assert.equal(result.failed.action, 'click');
  assert.equal(result.failed.ref, 'pay');
  assert.equal(result.failed.code, codes.NEEDS_CONFIRMATION);
  assert.ok(result.failed.message);
  assert.equal(result.failed.confirmation, confirmation);
  assert.equal(calls.length, 2, 'nothing after the gate is dispatched');
});

test('for_each stops at a gated item without dispatching later steps or items', async () => {
  const calls = [];
  const confirmation = {
    status: 'confirmation_required', code: codes.NEEDS_CONFIRMATION,
    action: 'click', ref: 'r2', target: 'Delete account', confirmationToken: 'tok_2'
  };
  const call = async (action, session, args) => {
    if (action === 'snapshot') return { nodes: [{ ref: 'r1', role: 'button', name: 'One' }, { ref: 'r2', role: 'button', name: 'Delete account' }] };
    calls.push([action, args]);
    return action === 'click' && args.ref === 'r2' ? confirmation : { ok: true };
  };
  const result = await runSteps(call, 'session-1', [
    { action: 'for_each', args: { role: 'button', limit: 2, steps: [{ action: 'click' }, { action: 'press', args: { key: 'Tab' } }] } }
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.failed.action, 'for_each');
  assert.equal(result.failed.ref, 'r2');
  assert.equal(result.failed.code, codes.NEEDS_CONFIRMATION);
  assert.equal(result.failed.message, result.failed.for_each.failed.message);
  assert.equal(result.failed.confirmation, confirmation);
  assert.equal(result.failed.for_each.failed.itemIndex, 2);
  assert.deepEqual(calls.filter(([action]) => action === 'click').map(([, args]) => args.ref), ['r1', 'r2']);
  assert.equal(calls.filter(([action]) => action === 'press').length, 1, 'the gated item skips its later step');
});

test('a successful batch can finish with a fresh snapshot', async () => {
  const call = async action => action === 'snapshot' ? { nodes: [] } : { ok: true };
  const result = await runSteps(call, 'session-1', [{ action: 'read' }], { snapshot: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.snapshot, { nodes: [] });
});

test('for_each normalization injects the item ref into ref-less selector steps', () => {
  const [step] = normalizeSteps([{
    action: 'for_each',
    args: {
      role: 'button', name: '职位*', limit: 3,
      steps: [
        { action: 'click' },
        { action: 'get', args: { kind: 'text', selector: '.detail' } },
        { action: 'fill', args: { text: 'x' } }
      ]
    }
  }]);
  assert.equal(step.args.limit, 3);
  assert.equal(step.args.steps[0].injectRef, true);
  assert.equal(step.args.steps[1].injectRef, undefined);
  assert.equal(step.args.steps[2].injectRef, true);
});

test('for_each rejects unbounded, nested and unsupported steps', () => {
  const forEach = args => normalizeSteps([{ action: 'for_each', args }]);
  assert.throws(() => forEach({ steps: [{ action: 'click' }] }), /requires role or name/);
  assert.throws(() => forEach({ role: 'button', steps: [] }), /Invalid steps/);
  assert.throws(() => forEach({ role: 'button', limit: forEachMaxItems + 1, steps: [{ action: 'read' }] }), /Invalid limit/);
  assert.throws(() => forEach({
    role: 'button', limit: forEachMaxItems,
    steps: Array.from({ length: forEachMaxSteps }, () => ({ action: 'read' }))
  }), /bounded/);
  assert.throws(() => forEach({
    role: 'button', limit: forEachMaxItems,
    steps: Array.from({ length: 6 }, () => ({ action: 'read' }))
  }), /bounded/);
  assert.throws(() => forEach({ role: 'button', steps: [{ action: 'for_each', args: { role: 'button' } }] }), /Nested for_each/);
  assert.throws(() => forEach({ role: 'button', steps: [{ action: 'screenshot' }] }), /Unsupported step/);
  assert.throws(() => forEach({ role: 'button', steps: [{ action: 'click', args: { button: 'side' } }] }), /Invalid button/);
  assert.throws(() => forEach({ role: 'button', extra: true, steps: [{ action: 'read' }] }), /Unexpected arguments/);
});

const buttonList = () => ({
  nodes: [
    { ref: 'r1', role: 'button', name: '职位 1' },
    { ref: 'r2', role: 'button', name: '职位 2' },
    { ref: 'r3', role: 'text', name: '职位 3' },
    { ref: 'r4', role: 'button', name: '分类 1' }
  ],
  truncated: true
});

test('for_each wildcard names match without regex backtracking', async () => {
  // A name of many stars used to become one `.*` per star, so 40 stars against a 240-character
  // name blocked the host for about a minute while the regex engine tried every way to split
  // the text across adjacent wildcards.
  const nodes = [{ ref: 'r1', role: 'button', name: 'a'.repeat(240) }];
  const call = async (action) => action === 'snapshot' ? { nodes } : { ok: true };
  const started = Date.now();
  const result = await runSteps(call, 'session-1', [{
    action: 'for_each',
    args: { role: 'button', name: `${'*'.repeat(40)}z`, limit: 2, steps: [{ action: 'read' }] }
  }]);
  const loop = result.results[0].result;
  assert.equal(loop.matched, 0);
  assert.ok(Date.now() - started < 1_000, `wildcard match took ${Date.now() - started}ms`);
});

test('for_each wildcard names still match the way a glob does', async () => {
  const call = async (action) => action === 'snapshot' ? buttonList() : { ok: true };
  const names = async name => {
    const result = await runSteps(call, 'session-1', [{
      action: 'for_each',
      args: { role: 'button', name, limit: 2, steps: [{ action: 'read' }] }
    }]);
    return result.results[0].result.items.map(entry => entry.item.name);
  };
  assert.deepEqual(await names('职位 *'), ['职位 1', '职位 2']);
  assert.deepEqual(await names('*位*'), ['职位 1', '职位 2']);
  assert.deepEqual(await names('职位'), ['职位 1', '职位 2']);
  assert.deepEqual(await names('职位 * *'), []);
});

test('for_each snapshots once, matches, skips and injects item refs', async () => {
  const calls = [];
  const call = async (action, session, args) => {
    calls.push({ action, args });
    if (action === 'snapshot') return buttonList();
    if (action === 'get') return { kind: 'text', value: 'detail' };
    return { ok: true };
  };
  const result = await runSteps(call, 'session-1', [{
    action: 'for_each',
    args: {
      role: 'button', name: '职位', skip: 1, limit: 2,
      steps: [{ action: 'click' }, { action: 'get', args: { kind: 'text', selector: '.detail' } }]
    }
  }]);
  assert.equal(result.ok, true);
  assert.equal(result.completed, 1);
  const loop = result.results[0].result;
  assert.equal(loop.matched, 2);
  assert.equal(loop.skipped, 1);
  assert.equal(loop.completed, 1);
  assert.equal(loop.snapshotTruncated, true);
  assert.deepEqual(loop.items.map(entry => entry.item.ref), ['r2']);
  assert.deepEqual(loop.items[0].results.map(entry => entry.action), ['click', 'get']);
  assert.deepEqual(calls.filter(entry => entry.action === 'click').map(entry => entry.args.ref), ['r2']);
  assert.equal(calls.filter(entry => entry.action === 'snapshot').length, 1);
});

test('for_each can use the top frame for its single snapshot', async () => {
  const calls = [];
  const call = async (action, session, args) => {
    calls.push({ action, args });
    if (action === 'snapshot') return { nodes: [] };
    return { ok: true };
  };
  await runSteps(call, 'session-1', [{
    action: 'for_each',
    args: { role: 'button', frames: 'top', steps: [{ action: 'read' }] }
  }]);
  assert.deepEqual(calls[0], { action: 'snapshot', args: { full: true, frames: 'top' } });
  assert.throws(() => normalizeSteps([{
    action: 'for_each', args: { role: 'button', frames: 'side', steps: [{ action: 'read' }] }
  }]), /Invalid frames/);
});

test('for_each scopes the snapshot and keeps an explicit ref explicit', async () => {
  const calls = [];
  const call = async (action, session, args) => {
    calls.push({ action, args });
    if (action === 'snapshot') return { nodes: [{ ref: 'a', role: 'button', name: 'A' }, { ref: 'b', role: 'button', name: 'B' }] };
    return { ok: true };
  };
  const result = await runSteps(call, 'session-1', [{
    action: 'for_each',
    args: { selector: '.list', role: 'button', limit: 2, steps: [{ action: 'click', args: { ref: 'toolbar', button: 'right' } }] }
  }]);
  assert.equal(result.ok, true);
  assert.equal(calls[0].action, 'snapshot');
  assert.equal(calls[0].args.selector, '.list');
  assert.deepEqual(calls.filter(entry => entry.action === 'click').map(entry => entry.args.ref), ['toolbar', 'toolbar']);
});

test('for_each stops at the first failing item and returns partial results', async () => {
  const call = async (action, session, args) => {
    if (action === 'snapshot') return buttonList();
    if (action === 'click' && args.ref === 'r2') throw Object.assign(new Error('Stale ref'), { code: 'STALE_REF' });
    return { ok: true };
  };
  const result = await runSteps(call, 'session-1', [
    { action: 'read' },
    { action: 'for_each', args: { role: 'button', limit: 2, steps: [{ action: 'click' }] } },
    { action: 'press', args: { key: 'Tab' } }
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.completed, 1);
  assert.equal(result.failed.index, 2);
  assert.equal(result.failed.action, 'for_each');
  assert.equal(result.failed.code, 'STALE_REF');
  assert.match(result.failed.error, /Item 2 \(click\): Stale ref/);
  assert.equal(result.failed.for_each.matched, 3);
  assert.deepEqual(result.failed.for_each.items.map(entry => entry.item.ref), ['r1']);
  assert.equal(result.results.length, 1);
});

test('for_each reports a snapshot failure at the loop step', async () => {
  const call = async action => {
    if (action === 'snapshot') throw Object.assign(new Error('Document loading'), { code: 'DOCUMENT_LOADING' });
    return {};
  };
  const result = await runSteps(call, 'session-1', [{
    action: 'for_each', args: { role: 'button', steps: [{ action: 'click' }] }
  }]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed, { index: 1, action: 'for_each', error: 'Document loading', code: 'DOCUMENT_LOADING' });
});

test('for_each with no matches completes empty', async () => {
  const call = async action => action === 'snapshot' ? { nodes: [] } : { ok: true };
  const result = await runSteps(call, 'session-1', [{
    action: 'for_each', args: { role: 'button', steps: [{ action: 'click' }] }
  }]);
  assert.equal(result.ok, true);
  assert.equal(result.results[0].result.matched, 0);
  assert.equal(result.results[0].result.completed, 0);
});

test('MCP profiles expose the core surface by default and everything on request', () => {
  const core = toolList('core').map(tool => tool.name), full = toolList('full').map(tool => tool.name);
  assert.ok(core.includes('tab_ferre_run'));
  assert.ok(core.includes('tab_ferre_snapshot'));
  assert.ok(!core.includes('tab_ferre_pdf'));
  assert.ok(full.includes('tab_ferre_pdf'));
  assert.ok(full.length > core.length);
});
