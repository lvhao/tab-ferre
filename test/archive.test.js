import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

test('an unreadable session record is quarantined instead of blocking daemon start', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-archive-'));
  process.env.TAB_FERRE_HOME = home;
  const sessions = join(home, 'sessions');
  const good = randomUUID(), bad = randomUUID();
  mkdirSync(join(sessions, good), { recursive: true });
  mkdirSync(join(sessions, bad), { recursive: true });
  writeFileSync(join(sessions, good, 'state.json'),
    JSON.stringify({ id: good, mode: 'closed', created: 1, frames: [], logs: [] }));
  writeFileSync(join(sessions, bad, 'state.json'), '{not json');
  try {
    const { Archive } = await import('../src/archive.js');
    const archive = new Archive();
    assert.deepEqual(archive.all().map(item => item.id), [good]);
    assert.equal(existsSync(join(sessions, bad, 'state.corrupt.json')), true);

    const live = {
      id: randomUUID(), mode: 'agent', created: 2, lastUsed: 2, frames: [], logs: [],
      ax: { nodes: [{ role: 'button' }] }, axAt: 2, console: [{ text: 'log' }], errors: [{ text: 'error' }], settings: {}
    };
    archive.save(live);
    const state = JSON.parse(readFileSync(join(sessions, live.id, 'state.json'), 'utf8'));
    assert.equal('ax' in state, false);
    assert.equal('axAt' in state, false);
    assert.equal('console' in state, false);
    assert.equal('errors' in state, false);
    assert.equal(archive.get(live.id).ax.nodes.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
