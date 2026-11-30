import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stageRuntime, activateRuntime, rollbackRuntime, dependenciesInstalled, installDependencies } from '../src/runtime.js';

const exec = promisify(execFile);

function packageFixture(directory, version) {
  mkdirSync(join(directory, 'bin'), { recursive: true });
  mkdirSync(join(directory, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'tab-ferre', version }));
  writeFileSync(join(directory, 'bin', 'tab-ferre.js'), `console.log('${version}')`);
  writeFileSync(join(directory, 'node_modules', 'dep', 'index.js'), 'export default true;');
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ferre-deps-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('staging leaves the running copy alone; activation retains a recoverable prior version', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-runtime-'));
  try {
    const source = join(directory, 'source'), destination = join(directory, 'runtime');
    packageFixture(source, '1.1.0');
    packageFixture(destination, '1.0.0');
    const staged = stageRuntime({ source, destination, modules: ['node_modules/dep'] });
    assert.equal(JSON.parse(readFileSync(join(destination, 'package.json'))).version, '1.0.0');
    assert.equal(JSON.parse(readFileSync(join(staged, 'package.json'))).version, '1.1.0');
    activateRuntime(staged, { destination });
    assert.equal(JSON.parse(readFileSync(join(destination, 'package.json'))).version, '1.1.0');
    assert.equal(rollbackRuntime({ destination }), true);
    assert.equal(JSON.parse(readFileSync(join(destination, 'package.json'))).version, '1.0.0');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an activation rename failure restores the old runtime before reporting failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-runtime-'));
  try {
    const source = join(directory, 'source'), destination = join(directory, 'runtime');
    packageFixture(source, '1.1.0');
    packageFixture(destination, '1.0.0');
    const staged = stageRuntime({ source, destination, modules: ['node_modules/dep'] });
    assert.throws(() => activateRuntime(staged, {
      destination, rename(from, to) {
        if (from === staged) throw new Error('disk failure');
        renameSync(from, to);
      }
    }), /disk failure/);
    assert.equal(JSON.parse(readFileSync(join(destination, 'package.json'))).version, '1.0.0');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the stable native launcher recovers a host which crashes before initialization', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-launcher-'));
  try {
    const runtime = join(directory, 'runtime'), previous = `${runtime}.previous`;
    packageFixture(runtime, '1.1.0');
    packageFixture(previous, '1.0.0');
    writeFileSync(join(runtime, 'bin', 'tab-ferre.js'), "throw new Error('broken runtime');");
    writeFileSync(join(previous, 'bin', 'tab-ferre.js'),
      "process.send({ type: 'tab-ferre-ready' }); console.log('previous host started'); process.disconnect();");
    const launcher = join(directory, 'native-launcher.cjs');
    copyFileSync(new URL('../src/native-launcher.cjs', import.meta.url), launcher);
    const { stdout } = await exec(process.execPath, [launcher], { timeout: 10000 });
    assert.match(stdout, /previous host started/);
    assert.equal(JSON.parse(readFileSync(join(runtime, 'package.json'))).version, '1.0.0');
    assert.equal(existsSync(previous), false);
    assert.equal(JSON.parse(readFileSync(join(directory, 'updates.json'))).failedVersion, '1.1.0');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('dependenciesInstalled requires yaml and the MCP SDK', () => {
  assert.equal(dependenciesInstalled(specifier => specifier), true);
  assert.equal(dependenciesInstalled(specifier => {
    if (specifier === 'yaml') throw new Error('missing');
    return specifier;
  }), false);
  assert.equal(dependenciesInstalled(specifier => {
    if (specifier.includes('@modelcontextprotocol/sdk')) throw new Error('missing');
    return specifier;
  }), false);
  assert.equal(dependenciesInstalled(() => { throw new Error('missing'); }), false);
});

test('installDependencies installs from the lockfile with npm ci', () => {
  const { dir, done } = scratch();
  try {
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    const calls = [], logs = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    };
    installDependencies({ source: dir, node: '/usr/bin/node', npmExecPath: '', spawn, log: message => logs.push(message) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, join('/usr/bin', process.platform === 'win32' ? 'npm.cmd' : 'npm'));
    assert.deepEqual(calls[0].args, ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
    assert.equal(calls[0].options.cwd, dir);
    assert.match(logs[0], /安装依赖/);
  } finally { done(); }
});

test('installDependencies runs npm through the npm CLI when started by npm', () => {
  const { dir, done } = scratch();
  try {
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    let call;
    installDependencies({
      source: dir, node: '/custom/node', npmExecPath: '/custom/npm-cli.js',
      spawn: (command, args, options) => { call = { command, args, options }; return { status: 0 }; },
      log: () => {}
    });
    assert.equal(call.command, '/custom/node');
    assert.deepEqual(call.args, ['/custom/npm-cli.js', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  } finally { done(); }
});

test('installDependencies refuses to guess without a lockfile', () => {
  const { dir, done } = scratch();
  try {
    assert.throws(
      () => installDependencies({ source: dir, spawn: () => assert.fail('must not spawn'), log: () => {} }),
      /npm ci/
    );
  } finally { done(); }
});

test('installDependencies reports a failed npm ci', () => {
  const { dir, done } = scratch();
  try {
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    assert.throws(
      () => installDependencies({
        source: dir, node: '/usr/bin/node', npmExecPath: '',
        spawn: () => ({ status: 1 }), log: () => {}
      }),
      /退出码 1/
    );
  } finally { done(); }
});
