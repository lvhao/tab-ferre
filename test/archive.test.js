import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

test('an unreadable session record is quarantined and volatile views stay out of state.json', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-archive-'));
  process.env.TAB_FERRE_HOME = home;
  const sessions = join(home, 'sessions');
  const good = randomUUID(), bad = randomUUID();
  mkdirSync(join(sessions, good), { recursive: true });
  mkdirSync(join(sessions, bad), { recursive: true });
  writeFileSync(join(sessions, good, 'state.json'),
    JSON.stringify({ id: good, mode: 'closed', created: 1, logs: [] }));
  writeFileSync(join(sessions, bad, 'state.json'), '{not json');
  try {
    const { Archive } = await import('../src/archive.js');
    const archive = new Archive();
    assert.deepEqual(archive.all().map(item => item.id), [good]);
    assert.equal(existsSync(join(sessions, bad, 'state.corrupt.json')), true);

    const live = {
      id: randomUUID(), mode: 'agent', created: 2, lastUsed: 2, logs: [],
      ax: { nodes: [{ role: 'button' }] }, axAt: 2, console: [{ text: 'log' }], errors: [{ text: 'error' }], settings: {}
    };
    archive.save(live);
    const state = JSON.parse(readFileSync(join(sessions, live.id, 'state.json'), 'utf8'));
    assert.equal('ax' in state, false);
    assert.equal('axAt' in state, false);
    assert.equal('console' in state, false);
    assert.equal('errors' in state, false);
    assert.equal(archive.get(live.id).ax.nodes.length, 1);

    const frozen = { id: randomUUID(), mode: 'agent', created: 3, lastUsed: 3, logs: [], keepLiveMode: 'frozen', keepLive: true };
    archive.save(frozen);
    const frozenState = JSON.parse(readFileSync(join(sessions, frozen.id, 'state.json'), 'utf8'));
    assert.equal(frozenState.keepLiveMode, 'frozen');
    assert.equal(frozenState.keepLive, false);
    assert.equal(archive.get(frozen.id).keepLiveMode, 'frozen');
    assert.equal(archive.get(frozen.id).keepLive, false);

    const legacyLive = randomUUID(), legacyOff = randomUUID();
    mkdirSync(join(sessions, legacyLive), { recursive: true });
    mkdirSync(join(sessions, legacyOff), { recursive: true });
    writeFileSync(join(sessions, legacyLive, 'state.json'),
      JSON.stringify({ id: legacyLive, mode: 'agent', created: 4, logs: [], keepLive: true }));
    writeFileSync(join(sessions, legacyOff, 'state.json'),
      JSON.stringify({ id: legacyOff, mode: 'agent', created: 5, logs: [], keepLive: false }));
    const reloaded = new Archive();
    assert.equal(reloaded.get(legacyLive).keepLiveMode, 'live');
    assert.equal(reloaded.get(legacyLive).keepLive, true);
    assert.equal(reloaded.get(legacyOff).keepLiveMode, 'throttled');
    assert.equal(reloaded.get(legacyOff).keepLive, false);

    // A corrupt record can quote its own text inside the JSON parse error. The quarantine
    // log line must not repeat a credential from it, while the record itself is renamed as-is.
    const seeded = randomUUID();
    mkdirSync(join(sessions, seeded), { recursive: true });
    writeFileSync(join(sessions, seeded, 'state.json'), 'token=TOK_ARCHIVE');
    const logged = [];
    const original = console.error;
    console.error = (...parts) => logged.push(parts.join(' '));
    try { new Archive(); } finally { console.error = original; }
    const line = logged.find(text => text.includes(seeded));
    assert.ok(line, 'the skipped record is reported');
    assert.match(line, /skipped unreadable session/);
    assert.equal(line.includes('TOK_ARCHIVE'), false);
    assert.equal(existsSync(join(sessions, seeded, 'state.corrupt.json')), true);
    assert.equal(readFileSync(join(sessions, seeded, 'state.corrupt.json'), 'utf8'), 'token=TOK_ARCHIVE');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
