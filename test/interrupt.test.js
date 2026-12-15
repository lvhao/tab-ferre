import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.js';
import { createSafety } from '../src/safety.js';
import { lifecyclePolicy } from '../src/lifecycle.js';

const owner = 'b'.repeat(32);

function memoryArchive() {
  const sessions = new Map();
  return {
    get(id) { return sessions.get(id); },
    all() { return [...sessions.values()]; },
    save(session) { sessions.set(session.id, session); },
    log(session, action, outcome = 'ok') { session.logs.push({ at: 1, action, outcome }); this.save(session); },
    prune() {}
  };
}

function fixture(context) {
  let rejectWait;
  const calls = [];
  const bridge = {
    ws: {},
    async call(session, action, args = {}) {
      calls.push({ session, action, args });
      if (action === 'open') return { mode:'agent', windowId:1, tabId:7 };
      if (action === 'interrupt') {
        rejectWait?.(Object.assign(new Error('Interrupted'), { code:'INTERRUPTED', status:409, dispatched:true }));
        return { mode:'human', interrupted:true, tabId:7 };
      }
      if (action === 'wait') return new Promise((_, reject) => { rejectWait = reject; });
      if (action === 'resume') return { mode:'agent', tabId:7 };
      if (action === 'snapshot') return { nodes: [] };
      return { ok:true };
    }
  };
  const stateDir = mkdtempSync(join(tmpdir(), 'tab-ferre-interrupt-'));
  const safety = createSafety({ stateDir });
  const workspace = createWorkspace({ archive: memoryArchive(), bridge, safety, policy: lifecyclePolicy({}) });
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return { workspace, bridge, safety, calls };
}

test('interrupt bypasses a busy session, aborts the wait without retry, and mints a restore token', async context => {
  const { workspace, calls } = fixture(context);
  const session = await workspace.open(owner, { url: 'https://fixture.test', name: '长任务', new_round: true });
  await workspace.perform({ owner }, session.id, 'snapshot', {});

  const waiting = workspace.perform({ owner }, session.id, 'wait', { condition:'time', value:'5000' });
  await new Promise(resolve => setTimeout(resolve, 10));
  // The session is busy: ordinary actions are refused, interrupt is not.
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => error.code === 'TAB_BUSY');
  const result = await workspace.perform({ owner }, session.id, 'interrupt', {});
  assert.equal(result.mode, 'human');
  assert.equal(result.interrupted, true);
  assert.match(result.restoreToken, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  await assert.rejects(waiting, error => error.code === 'INTERRUPTED');
  assert.equal(calls.filter(call => call.action === 'wait').length, 1, 'an interrupted wait is not retried');
  assert.equal((await workspace.inspect({ owner }, session.id)).mode, 'human');

  // Already human: no second extension call, same restore capability.
  const before = calls.filter(call => call.action === 'interrupt').length;
  const again = await workspace.perform({ owner }, session.id, 'interrupt', {});
  assert.equal(again.mode, 'human');
  assert.equal(again.interrupted, false);
  assert.equal(again.restoreToken, result.restoreToken);
  assert.equal(calls.filter(call => call.action === 'interrupt').length, before);

  const restored = await workspace.perform({ owner }, session.id, 'handoff_restore',
    { restoreToken: result.restoreToken });
  assert.equal(restored.mode, 'agent');
  // A human may have changed the page: the next snapshot is full, not a delta.
  const snapshot = await workspace.perform({ owner }, session.id, 'snapshot', {});
  assert.ok(Array.isArray(snapshot.nodes));
  assert.equal(snapshot.delta, undefined);
});

test('interrupt is allowed while the owner is stopped by a challenge', async context => {
  const { workspace, safety } = fixture(context);
  const session = await workspace.open(owner, { url: 'https://fixture.test', name: '风控', new_round: true });
  safety.stop(owner, { reason:'challenge-tier-3' });
  await assert.rejects(workspace.perform({ owner }, session.id, 'snapshot', {}), error => error.code === 'STOPPED');
  const result = await workspace.perform({ owner }, session.id, 'interrupt', {});
  assert.equal(result.mode, 'human');
});
