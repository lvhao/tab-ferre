import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-upgrade-'));
process.env.TAB_FERRE_HOME = directory;
process.env.TAB_FERRE_AGENT_HOME = directory;
process.env.TAB_FERRE_NATIVE_DIR = join(directory, 'NativeMessagingHosts');
const { setup } = await import('../src/setup.js');
const { client } = await import('../src/client.js');
const { encodeFrame } = await import('../src/framing.js');
const { packageVersion } = await import('../src/config.js');

test('an installed native host switches builds at idle and reconnects without reloading the extension', {
  timeout: 30000
}, async () => {
  const call = client();
  let child, stopping = false, launches = 0;
  let errors = '';
  const launchChromeHost = () => {
    if (stopping || launches >= 3) return;
    launches++;
    child = spawn(join(directory, 'native-host'), [`chrome-extension://${'a'.repeat(32)}/`], {
      stdio: ['pipe', 'pipe', 'pipe'], env: process.env
    });
    child.stdout.resume();
    child.stderr.on('data', data => { errors = (errors + data).slice(-4000); });
    child.stdin.on('error', () => {});
    child.stdin.write(encodeFrame({ type: 'hello', version: '9.9.9', protocol: 2, sessions: [] }));
    child.on('exit', () => { if (!stopping) launchChromeHost(); });
  };
  try {
    const first = await setup({ extension: 'store', id: 'a'.repeat(32), clients: 'none', call });
    assert.equal(first.state, 'needs_human');
    launchChromeHost();
    let old;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { old = await call('status'); if (old.extension) break; } catch {}
      await wait(25);
    }
    assert.equal(old?.extension, true, errors);
    const source = join(directory, 'next-release');
    cpSync(first.runtime, source, { recursive: true });
    const info = JSON.parse(readFileSync(join(source, 'package.json')));
    info.version = '0.1.2';
    writeFileSync(join(source, 'package.json'), JSON.stringify(info));
    const second = await setup({ source, clients: 'none', call });
    assert.equal(second.ready, true, `${JSON.stringify(second)} ${errors}`);
    assert.equal(second.version, '0.1.2');
    assert.equal(second.extension.connected, true);
    assert.equal((await call('status')).extensionVersion, '9.9.9');
    assert.notEqual((await call('status')).build, old.build);
    assert.equal(existsSync(`${first.runtime}.previous`), true);
    assert.equal(JSON.parse(readFileSync(join(`${first.runtime}.previous`, 'package.json'))).version, packageVersion);
    assert.equal(launches, 2);
  } finally {
    stopping = true;
    if (child && child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.stdin.end();
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
