import assert from 'node:assert/strict';
import test from 'node:test';
import { maxSteps, normalizeSteps, runSteps } from '../src/batch.js';
import { toolList } from '../src/mcp.js';

test('batch steps are validated against the action catalog', () => {
  assert.throws(() => normalizeSteps([]), /1-20/);
  assert.throws(() => normalizeSteps(Array.from({ length: maxSteps + 1 }, () => ({ action: 'read' }))), /1-20/);
  assert.throws(() => normalizeSteps([{ action: 'nope' }]), /Unsupported step/);
  assert.throws(() => normalizeSteps([{ action: 'read', extra: true }]), /Invalid step 1/);
  assert.throws(() => normalizeSteps([{ action: 'screenshot' }]), /Unsupported step/);
  assert.throws(() => normalizeSteps([{ action: 'click', args: {} }]), /Invalid ref/);
  assert.deepEqual(normalizeSteps([{ action: 'read' }]), [{ action: 'read', args: {} }]);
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

test('a successful batch can finish with a fresh snapshot', async () => {
  const call = async action => action === 'snapshot' ? { nodes: [] } : { ok: true };
  const result = await runSteps(call, 'session-1', [{ action: 'read' }], { snapshot: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.snapshot, { nodes: [] });
});

test('MCP profiles expose the core surface by default and everything on request', () => {
  const core = toolList('core').map(tool => tool.name), full = toolList('full').map(tool => tool.name);
  assert.ok(core.includes('tab_ferre_run'));
  assert.ok(core.includes('tab_ferre_snapshot'));
  assert.ok(!core.includes('tab_ferre_pdf'));
  assert.ok(full.includes('tab_ferre_pdf'));
  assert.ok(full.length > core.length);
});
