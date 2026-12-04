import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-update-'));
process.env.TAB_FERRE_HOME = directory;
const { update, updateDue, newerVersion, latestRelease, scheduleUpdates } = await import('../src/update.js');
const { readJson, writeJson } = await import('../src/files.js');
const path = join(directory, 'updates.json');
after(() => rmSync(directory, { recursive: true, force: true }));

function fixture(state = {}) {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(join(directory, 'runtime'), { recursive: true });
  writeFileSync(join(directory, 'runtime', 'package.json'), JSON.stringify({ name: 'tab-ferre', version: '1.0.0' }));
  writeJson(path, { enabled: true, ...state });
}

test('a downloaded update waits for browser idle, then installs without downloading again', async () => {
  fixture();
  const source = join(directory, 'package');
  mkdirSync(source);
  writeJson(join(source, 'package.json'), { name: 'tab-ferre', version: '1.1.0' });
  let downloads = 0, checks = 0, installs = 0, busy = true;
  const options = {
    automatic: true, now: () => 100000000,
    latest: async () => { checks++; return { version: '1.1.0' }; },
    download: async () => { downloads++; return source; },
    install: async () => {
      installs++;
      if (busy) throw Object.assign(new Error('active tabs'), { code: 'UPDATE_BUSY' });
      return { ok: true, extension: { mode: 'store' }, next: [] };
    }
  };
  const first = await update(options);
  assert.equal(first.state, 'deferred');
  assert.equal(readJson(path).pending.version, '1.1.0');
  busy = false;
  const second = await update(options);
  assert.equal(second.state, 'updated');
  assert.equal(readJson(path).pending, null);
  assert.deepEqual({ checks, downloads, installs }, { checks: 1, downloads: 1, installs: 2 });
});

test('network failures leave the installed runtime untouched and back off for one hour', async () => {
  fixture();
  const before = readFileSync(join(directory, 'runtime', 'package.json'), 'utf8');
  const now = 100000000;
  await assert.rejects(update({
    automatic: true, now: () => now, latest: async () => { throw new Error('network down'); }
  }), /network down/);
  const state = readJson(path);
  assert.equal(updateDue(state, now + 1000), false);
  assert.equal(updateDue(state, now + 3600001), true);
  assert.equal(readFileSync(join(directory, 'runtime', 'package.json'), 'utf8'), before);
  assert.equal(updateDue({ enabled: true, checkedAt: now, lastError: 'download failed', errorAt: now }, now + 3600001), true);
});

test('automatic checks run daily and do not reinstall a version that previously failed startup', async () => {
  fixture({ checkedAt: 100000000, failedVersion: '1.1.0' });
  assert.equal(updateDue(readJson(path), 100000001), false);
  assert.equal(updateDue(readJson(path), 100000000 + 86400001), true);
  let downloads = 0;
  const result = await update({
    automatic: true, now: () => 100000000 + 86400001,
    latest: async () => ({ version: '1.1.0' }),
    download: async () => { downloads++; }
  });
  assert.equal(result.state, 'previous_failure');
  assert.equal(downloads, 0);
});

test('a pending release cannot downgrade an installation that was upgraded manually', async () => {
  fixture({ pending: { version: '0.9.0', source: '/obsolete/download' } });
  const result = await update({
    automatic: true,
    install: async () => { assert.fail('an older pending package must never be installed'); }
  });
  assert.equal(result.state, 'current');
  assert.equal(readJson(path).pending, null);
});

test('a failed candidate is cleared so a later fixed release can be discovered', async () => {
  fixture();
  const source = join(directory, 'package');
  mkdirSync(source);
  writeJson(join(source, 'package.json'), { name: 'tab-ferre', version: '1.1.0' });
  await assert.rejects(update({
    latest: async () => ({ version: '1.1.0' }), download: async () => source,
    install: async () => { throw new Error('candidate cannot initialize'); }
  }), /cannot initialize/);
  const state = readJson(path);
  assert.equal(state.pending, null);
  assert.equal(state.failedVersion, '1.1.0');
  let installed = false;
  await update({
    latest: async () => ({ version: '1.1.1' }), download: async () => source,
    install: async () => { installed = true; return { ok: true }; }
  });
  assert.equal(installed, true);
});

test('registry metadata must identify the expected stable package and compatible protocol', async () => {
  const release = metadata => latestRelease({ fetcher: async () => ({ ok: true, json: async () => metadata }) });
  await assert.rejects(release({ name: 'other', version: '1.1.0' }), /invalid/);
  await assert.rejects(release({ name: 'tab-ferre', version: '1.1.0-beta.1' }), /invalid/);
  await assert.rejects(release({ name: 'tab-ferre', version: '1.1.0', tabFerre: { protocol: 1 } }),
    error => error.code === 'VERSION_MISMATCH');
  // Metadata without a protocol is a legacy protocol-1 release, which this protocol-2 host refuses.
  await assert.rejects(release({ name: 'tab-ferre', version: '1.1.0' }),
    error => error.code === 'VERSION_MISMATCH');
  assert.equal((await release({ name: 'tab-ferre', version: '1.1.0', tabFerre: { protocol: 2 } })).version, '1.1.0');
  assert.equal(newerVersion('1.10.0', '1.9.9'), true);
  assert.equal(newerVersion('1.0.0', '1.1.0'), false);
});

test('the host scheduler launches at most one updater and stops scheduling when Chrome closes', () => {
  const callbacks = [], children = [];
  let due = true;
  const timers = {
    setTimeout: fn => { callbacks.push(fn); return { unref() {} }; },
    setInterval: fn => { callbacks.push(fn); return { unref() {} }; },
    clearTimeout() {}, clearInterval() {}
  };
  const stop = scheduleUpdates({
    read: () => ({}), due: () => due, timers,
    launch: () => { const child = new EventEmitter(); child.unref = () => {}; children.push(child); return child; }
  });
  callbacks[0]();
  callbacks[1]();
  assert.equal(children.length, 1);
  children[0].emit('exit', 0);
  due = false;
  callbacks[1]();
  assert.equal(children.length, 1);
  due = true;
  stop();
  callbacks[1]();
  assert.equal(children.length, 1);
});
