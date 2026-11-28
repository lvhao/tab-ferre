import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLauncher, daemonEnvironment, label, plist } from '../src/resident.js';
import { buildId, installRuntime, installedBuild, productionModules, runtimeDir, sourceFingerprint } from '../src/runtime.js';
import {
  ensureRunning, installResident, residentStatus, startService, stopService, uninstallService, updateService
} from '../src/service.js';

const offline = () => Object.assign(new Error('Daemon offline'), { code: 'DAEMON_OFFLINE' });

test('the launch agent runs serve, starts at login and restarts after a crash', () => {
  const body = plist({
    node: '/opt/node & co/bin/node', script: '/repo/bin/tab-ferre.js', log: '/home/u/.tab-ferre/daemon.log',
    env: { TAB_FERRE_PORT: '17373', TAB_FERRE_HOME: '/home/u/.tab-ferre' }
  });
  assert.match(body, new RegExp(`<key>Label</key>\\n  <string>${label}</string>`));
  assert.match(body, /<string>\/opt\/node &amp; co\/bin\/node<\/string>/);
  assert.match(body, /<string>\/repo\/bin\/tab-ferre\.js<\/string>/);
  assert.match(body, /<string>serve<\/string>/);
  assert.match(body, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(body, /<key>KeepAlive<\/key><true\/>/);
  assert.match(body, /<key>ExitTimeOut<\/key><integer>45<\/integer>/);
  assert.match(body, /<key>TAB_FERRE_PORT<\/key>\n    <string>17373<\/string>/);
  assert.match(body, /<key>StandardErrorPath<\/key>\n  <string>\/home\/u\/\.tab-ferre\/daemon\.log<\/string>/);
  assert.ok(plist({ env: {} }).includes(join(runtimeDir, 'bin', 'tab-ferre.js')));
});

test('only daemon settings are carried into the agent environment', () => {
  assert.deepEqual(
    daemonEnvironment({ PATH: '/bin', TAB_FERRE_HOME: '/h', TAB_FERRE_PORT: '1', TAB_FERRE_OWNER: 'o', TAB_FERRE_RESIDENT: 'off' }),
    { TAB_FERRE_HOME: '/h', TAB_FERRE_PORT: '1' }
  );
});

test('installing writes the agent, loads it and starts it through launchd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-launchd-'));
  try {
    const file = join(dir, 'com.tab-ferre.daemon.plist'), calls = [];
    const launchd = createLauncher({
      platform: 'darwin', uid: 501, env: {}, stateHome: dir, file,
      render: () => 'agent-body',
      run: args => { calls.push(args); return { ok: true, output: '' }; }
    });
    assert.equal(launchd.supported, true);
    assert.equal(launchd.installed(), false);
    await launchd.install();
    assert.equal(readFileSync(file, 'utf8'), 'agent-body');
    assert.deepEqual(calls, [
      ['bootout', `gui/501/${label}`],
      ['enable', `gui/501/${label}`],
      ['bootstrap', 'gui/501', file]
    ]);
    assert.equal(launchd.installed(), true);
    calls.length = 0;
    assert.equal(await launchd.start(), true);
    assert.deepEqual(calls, [['print', `gui/501/${label}`], ['kickstart', `gui/501/${label}`]]);
    calls.length = 0;
    launchd.remove();
    assert.deepEqual(calls, [['bootout', `gui/501/${label}`]]);
    assert.equal(launchd.installed(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a booted-out agent is bootstrapped again instead of kickstarted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-launchd-'));
  try {
    const file = join(dir, 'com.tab-ferre.daemon.plist'), calls = [];
    const launchd = createLauncher({
      platform: 'darwin', uid: 501, env: {}, stateHome: dir, file, render: () => 'agent-body',
      run: args => {
        calls.push(args);
        return { ok: args[0] !== 'print', output: '' };
      }
    });
    await launchd.install();
    calls.length = 0;
    await launchd.start();
    assert.deepEqual(calls, [
      ['print', `gui/501/${label}`],
      ['enable', `gui/501/${label}`],
      ['bootstrap', 'gui/501', file]
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a transient bootstrap failure right after bootout is retried', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-launchd-'));
  try {
    const file = join(dir, 'com.tab-ferre.daemon.plist'), calls = [];
    let attempts = 0;
    const launchd = createLauncher({
      platform: 'darwin', uid: 501, env: {}, stateHome: dir, file, render: () => 'agent-body',
      run: args => {
        calls.push(args);
        if (args[0] !== 'bootstrap') return { ok: true, output: '' };
        attempts += 1;
        return { ok: attempts > 1, output: 'Bootstrap failed: 5: Input/output error' };
      }
    });
    await launchd.install();
    assert.equal(attempts, 2);
    assert.equal(calls.filter(args => args[0] === 'bootstrap').length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('TAB_FERRE_RESIDENT=off keeps launchd untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-launchd-'));
  try {
    const file = join(dir, 'com.tab-ferre.daemon.plist'), calls = [];
    const launchd = createLauncher({
      platform: 'darwin', uid: 501, env: { TAB_FERRE_RESIDENT: 'off' }, stateHome: dir, file,
      run: args => { calls.push(args); return { ok: true, output: '' }; }
    });
    assert.equal(launchd.supported, false);
    assert.equal(launchd.installed(), false);
    await assert.rejects(launchd.install(), /only supported on macOS/);
    launchd.unload();
    launchd.remove();
    assert.deepEqual(calls, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function runtimeSource(directory) {
  const write = (path, body = path) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), body);
  };
  write('package.json', JSON.stringify({ version: '1.2.3', dependencies: { ws: '^8.0.0' } }));
  for (const name of ['bin/tab-ferre.js', 'src/config.js', 'extension/manifest.json', 'viewer/index.html',
    'scripts/start.js', 'skills/demo/SKILL.md', 'README.md', 'CONTEXT.md']) write(name);
  write('node_modules/ws/package.json', '{"name":"ws"}');
  write('node_modules/jsdom/package.json', '{"name":"jsdom"}');
}

test('installRuntime snapshots the package and its production dependencies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-runtime-'));
  try {
    const source = join(dir, 'source'), destination = join(dir, 'runtime');
    runtimeSource(source);
    assert.equal(installRuntime({ source, destination, modules: ['node_modules/ws'] }), destination);
    assert.equal(readFileSync(join(destination, 'bin/tab-ferre.js'), 'utf8'), 'bin/tab-ferre.js');
    assert.ok(existsSync(join(destination, 'node_modules/ws/package.json')));
    assert.ok(!existsSync(join(destination, 'node_modules/jsdom')), 'dev dependencies must be left out');
    const marker = JSON.parse(readFileSync(join(destination, 'runtime.json'), 'utf8'));
    assert.equal(marker.version, '1.2.3');
    assert.equal(marker.source, source);
    assert.deepEqual(readdirSync(dir).sort(), ['runtime', 'source'], 'no temporary copies remain');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('installRuntime atomically replaces the previous copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-runtime-'));
  try {
    const source = join(dir, 'source'), destination = join(dir, 'runtime');
    runtimeSource(source);
    installRuntime({ source, destination, modules: ['node_modules/ws'] });
    writeFileSync(join(destination, 'obsolete.js'), 'old');
    writeFileSync(join(source, 'bin/tab-ferre.js'), 'next');
    writeFileSync(join(source, 'package.json'), JSON.stringify({ version: '2.0.0', dependencies: { ws: '^8.0.0' } }));
    installRuntime({ source, destination, modules: ['node_modules/ws'] });
    assert.equal(readFileSync(join(destination, 'bin/tab-ferre.js'), 'utf8'), 'next');
    assert.ok(!existsSync(join(destination, 'obsolete.js')));
    assert.equal(JSON.parse(readFileSync(join(destination, 'runtime.json'), 'utf8')).version, '2.0.0');
    assert.deepEqual(readdirSync(dir).sort(), ['runtime', 'source']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the runtime marker records the packaged build and follows content changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-runtime-'));
  try {
    const source = join(dir, 'source'), destination = join(dir, 'runtime');
    runtimeSource(source);
    const build = sourceFingerprint({ source });
    installRuntime({ source, destination, modules: ['node_modules/ws'] });
    assert.equal(JSON.parse(readFileSync(join(destination, 'runtime.json'), 'utf8')).build, build);
    assert.equal(installedBuild({ destination }), build);
    assert.equal(buildId({ source: destination }), build);
    writeFileSync(join(source, 'src/config.js'), 'changed');
    assert.notEqual(sourceFingerprint({ source }), build);
    assert.equal(buildId({ source }), sourceFingerprint({ source }), 'a checkout reports its own content');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('installRuntime leaves an in-place runtime alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-runtime-'));
  try {
    assert.equal(installRuntime({ source: dir, destination: dir }), dir);
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('productionModules keeps the production closure without nested duplicates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-modules-'));
  try {
    mkdirSync(join(dir, 'node_modules/ws/node_modules/nested'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { ws: '^8.0.0' } }));
    const list = () => [dir, join(dir, 'node_modules/ws'), join(dir, 'node_modules/ws/node_modules/nested')].join('\n');
    assert.deepEqual(productionModules(dir, list), [join('node_modules', 'ws')]);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { ws: '^8.0.0', missing: '^1.0.0' } }));
    assert.equal(productionModules(dir, list), null, 'an incomplete tree falls back to copying everything');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function harness({
  supported = true, installed = false, online = false, build = 'build', rootPath = '/runtime',
  draining = false, plist = installed, interrupted = 0, node = process.execPath
} = {}) {
  const events = [];
  const call = async action => {
    if (action === 'shutdown') {
      if (!online) throw offline();
      events.push('shutdown');
      online = false;
      return { stopped: true, interrupted };
    }
    if (!online) throw offline();
    return { online: true, extension: true, pid: 7, build, root: rootPath, node, draining };
  };
  const launchd = {
    supported,
    file: '/tmp/com.tab-ferre.daemon.plist',
    installed: () => supported && installed,
    matches: () => supported && installed && plist,
    install() { events.push('install'); installed = true; online = true; },
    start() { events.push('start'); online = true; },
    unload() { events.push('unload'); online = false; },
    remove() { events.push('remove'); installed = false; online = false; }
  };
  const spawn = () => { events.push('spawn'); online = true; };
  return { call, launchd, spawn, events, online: () => online };
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-update-'));
  return { dir, lockFile: join(dir, 'update.lock'), clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test('installResident interrupts the running daemon before unloading the agent', async () => {
  const host = harness({ installed: false, online: true, interrupted: 2 });
  const message = await installResident(host.call, {
    launchd: host.launchd, snapshot: () => host.events.push('runtime'), build: 'build'
  });
  assert.deepEqual(host.events, ['shutdown', 'unload', 'runtime', 'install']);
  assert.equal(host.online(), true);
  assert.match(message, /常驻服务已就绪/);
  assert.match(message, /runtime/);
  assert.match(message, /已中断 2 个正在执行的命令/);
});

test('updateService leaves a current daemon and resident copy untouched', async () => {
  const place = scratch();
  try {
    const host = harness({ installed: true, online: true, build: 'same', rootPath: '/runtime' });
    const result = await updateService(host.call, {
      launchd: host.launchd, build: 'same', installed: 'same', expectedRoot: '/runtime',
      lockFile: place.lockFile, snapshot: () => host.events.push('runtime')
    });
    assert.equal(result.updated, false);
    assert.deepEqual(host.events, []);
    assert.match(result.note, /最新/);
  } finally { place.clean(); }
});

test('updateService drains and replaces a daemon running a stale build', async () => {
  const place = scratch();
  try {
    const host = harness({ installed: true, online: true, build: 'old', rootPath: '/runtime' });
    const result = await updateService(host.call, {
      launchd: host.launchd, build: 'new', installed: 'new', expectedRoot: '/runtime',
      lockFile: place.lockFile, snapshot: () => host.events.push('runtime')
    });
    assert.equal(result.updated, true);
    assert.deepEqual(host.events, ['shutdown', 'unload', 'runtime', 'install']);
  } finally { place.clean(); }
});

test('updateService starts a stopped daemon without rewriting a current copy', async () => {
  const place = scratch();
  try {
    const host = harness({ installed: true, online: false, build: 'same', rootPath: '/runtime' });
    const result = await updateService(host.call, {
      launchd: host.launchd, build: 'same', installed: 'same', expectedRoot: '/runtime',
      lockFile: place.lockFile, snapshot: () => host.events.push('runtime')
    });
    assert.equal(result.updated, false);
    assert.deepEqual(host.events, ['start']);
  } finally { place.clean(); }
});

test('updateService restarts a stale daemon when launchd is unavailable', async () => {
  const place = scratch();
  try {
    const host = harness({ supported: false, online: true, build: 'old', rootPath: '/checkout' });
    const result = await updateService(host.call, {
      launchd: host.launchd, spawn: host.spawn, build: 'new', installed: 'new',
      expectedRoot: '/checkout', lockFile: place.lockFile
    });
    assert.equal(result.updated, true);
    assert.deepEqual(host.events, ['shutdown', 'spawn']);
  } finally { place.clean(); }
});

test('ensureRunning starts the installed agent instead of spawning a daemon', async () => {
  const host = harness({ installed: true });
  const status = await ensureRunning(host.call, { launchd: host.launchd });
  assert.deepEqual(host.events, ['start']);
  assert.equal(status.extension, true);
});

test('startService installs residency when it is missing', async () => {
  const host = harness({ installed: false });
  const status = await startService(host.call, {
    launchd: host.launchd, snapshot: () => host.events.push('runtime')
  });
  assert.deepEqual(host.events, ['unload', 'runtime', 'install']);
  assert.equal(status.extension, true);
});

test('stopService unloads the agent and reports the stop', async () => {
  const host = harness({ installed: true, online: true });
  assert.deepEqual(await stopService(host.call, { launchd: host.launchd }), { stopped: true });
  assert.deepEqual(host.events, ['unload']);
});

test('stopService keeps the previous offline error when nothing is resident', async () => {
  const host = harness({ installed: false });
  await assert.rejects(stopService(host.call, { launchd: host.launchd }), /Daemon offline/);
});

test('uninstallService removes the agent and stops the daemon', async () => {
  const host = harness({ installed: true, online: true });
  assert.deepEqual(await uninstallService(host.call, { launchd: host.launchd }), {
    removed: true, file: '/tmp/com.tab-ferre.daemon.plist'
  });
  assert.deepEqual(host.events, ['remove']);
  assert.equal(host.online(), false);
});

test('residentStatus reports support, installation and the runtime copy', () => {
  const status = residentStatus({ launchd: harness({ supported: false }).launchd });
  assert.equal(status.supported, false);
  assert.equal(status.installed, false);
  assert.equal(status.file, '/tmp/com.tab-ferre.daemon.plist');
  assert.equal(status.runtime, runtimeDir);
  assert.equal(typeof status.runtimeInstalled, 'boolean');
});
